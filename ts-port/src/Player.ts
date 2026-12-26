import * as THREE from 'three';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import type { GameAssets } from './AssetManager';
import { inputManager } from './InputManager';
import {
    AREAXSIZE, AREAYSIZE, TABLE_LENGTH, TABLE_HEIGHT, NET_HEIGHT, AILevel, TICK
} from './constants';
import { Ball, BallStatus } from './Ball';
import { AIController } from './AIController';
import type { Game } from './Game';
import { stype, SWING_NORMAL, SWING_POKE, SWING_SMASH, SWING_DRIVE, SWING_CUT, SWING_BLOCK, SERVE_MIN, SERVE_MAX, SERVE_NORMAL, SERVE_POKE, SERVE_SIDESPIN1, SERVE_SIDESPIN2 } from './SwingTypes';
import { PlayerType, PLAYER_TYPES, type PlayerAttributes } from './PlayerTypes';

// Player spin constants
export const SPIN_NORMAL = 0.4;
export const SPIN_POKE = -0.8;
export const SPIN_DRIVE = 0.8;
export const SPIN_SMASH = 0.2;
export const SPIN_CUT = -0.8;

// Corresponds to SERVEPARAM in Player.h
export const SERVEPARAM: number[][] = [
    [SERVE_NORMAL, 0.0, 0.0, 0.0, 0.1, 0.0, 0.2],
    [SERVE_POKE, 0.0, 0.0, 0.0, -0.3, 0.0, -0.6],
    [SERVE_SIDESPIN1, -0.6, 0.2, -0.8, 0.0, -0.6, -0.2],
    [SERVE_SIDESPIN2, 0.6, 0.2, 0.8, 0.0, 0.6, -0.2],
    [-1, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
];

// --- Status System Constants (from Player.h) ---
export const STATUS_MAX = 200;
export const RUN_SPEED = 2.0;
export const RUN_PENALTY = -0.1;
export const SWING_PENALTY = -0.5;
export const WALK_SPEED = 1.0;
export const WALK_BONUS = 1;
export const ACCEL_LIMIT = [0.8, 0.7, 0.6, 0.5]; // Corresponds to gameLevel {EASY, NORMAL, HARD, TSUBORISH}
export const ACCEL_PENALTY = -1;

// Player movement sensitivity when using Pointer Lock

// --- Player Constants ---
const PLAYER_MODEL_Y_OFFSET = -0.8;
const HUMAN_PLAYER_OPACITY = 0.2;
const ANIMATION_FADE_DURATION = 0.2;

const PREDICTION_INVALID_HEIGHT = -1.0;
const PREDICTION_MAX_FRAMES = 500;
const PREDICTION_TIME_STEP = 0.02; // 50 Hz simulation for prediction
const SHORT_SIMULATION_TIME_STEP = 0.01; // 100 Hz for short-term swing prediction
const SHORT_SIMULATION_FRAMES_SWING = 10;
const SHORT_SIMULATION_FRAMES_PREDICT = 20;

const PLAYER_FALLBACK_Z_OFFSET = 0.5;
const PLAYER_VELOCITY_LERP_FACTOR = 0.1;
const AUTO_MOVE_DISTANCE_THRESHOLD = 0.05;

const AI_ERROR_POSITION_SENSITIVITY = 0.5;
const SERVE_HIT_LEVEL = 0.9;

export type PlayerState = 'IDLE' | 'BACKSWING' | 'SWING_DRIVE' | 'SWING_CUT';

// Max speeds for each swing type (m/s)
const SWING_MAX_SPEEDS: { [key: string]: number } = {
    "F_NORMAL": 20.0,
    "F_DRIVE": 25.0,
    "F_SMASH": 30.0,
    "F_POKE": 15.0,
    "F_CUT": 15.0,
    "F_BLOCK": 15.0, // Added Block as it was missing from user list but exists in game
    "B_NORMAL": 15.0,
    "B_DRIVE": 20.0,
    "B_SMASH": 25.0,
    "B_POKE": 15.0,
    "B_CUT": 15.0,
    "B_BLOCK": 15.0 // Added Block
};

export class Player {
    public mesh: THREE.Group;
    public state: PlayerState = 'IDLE';
    public isInBackswing = false;
    public velocity = new THREE.Vector3();
    private prevVelocity = new THREE.Vector3();
    public prevPosition = new THREE.Vector3();
    public targetPosition: THREE.Vector2;
    public isAi: boolean;
    public predictedHitPosition = new THREE.Vector2();
    public side: number;
    public aiController?: AIController;
    public level: AILevel = AILevel.NORMAL;

    public status: number;
    public statusMax: number;

    public swingType: number = SWING_NORMAL;
    public swing: number = 0;
    public spin = new THREE.Vector2();
    public intendedShotStrength: number = 1.0;
    public playerType: PlayerType;
    public attributes: PlayerAttributes;

    private assets: GameAssets;
    private mixer!: THREE.AnimationMixer;
    private animationClips: { [name: string]: THREE.AnimationClip } = {};
    private currentAction: THREE.AnimationAction | null = null;

    private readonly MOVEMENT_ACCELERATION = 0.05;
    private readonly RALLY_MAX_SPEED = 4.0;
    private readonly POSITIONING_MAX_SPEED = 1.0;

    // Auto-assist properties
    private autoAssistActive = false;
    private autoAssistTarget = new THREE.Vector3();


    constructor(assets: GameAssets, isAi = false, side: number = 1, level: AILevel = AILevel.NORMAL, playerType: PlayerType = PlayerType.SHAKE_DRIVE) {
        this.assets = assets;
        this.isAi = isAi;
        this.side = side;
        this.level = level;
        this.mesh = new THREE.Group();
        this.targetPosition = new THREE.Vector2();
        this.playerType = playerType;
        this.attributes = PLAYER_TYPES.get(playerType)!;


        this.status = STATUS_MAX;
        this.statusMax = STATUS_MAX;

        if (this.assets.playerModel) {
            this.setupModelFromGltf(this.assets.playerModel);
        } else {
            console.error("Player model not found in assets!");
        }

        if (this.animationClips['Default']) {
            this.playAnimation('Default', true);
        } else if (Object.keys(this.animationClips).length > 0) {
            this.playAnimation(Object.keys(this.animationClips)[0], true);
        }
    }

    private setupModelFromGltf(gltf: GLTF) {
        // Clone the model to ensure each player instance has a unique object
        const model = SkeletonUtils.clone(gltf.scene);

        model.scale.set(1.0, 1.0, 1.0);
        model.position.y = PLAYER_MODEL_Y_OFFSET;
        model.rotation.y = 0; // Adjust rotation to face the table

        this.mesh.add(model);

        // Convert all materials to MeshStandardMaterial to ensure they react to lighting
        model.traverse((child) => {
            if ((child as THREE.Mesh).isMesh) {
                const meshChild = child as THREE.Mesh;

                const convertMaterial = (oldMat: THREE.Material): THREE.MeshStandardMaterial => {
                    const newMat = new THREE.MeshStandardMaterial();
                    // Copy essential properties from the old material
                    if ((oldMat as any).color) {
                        newMat.color.copy((oldMat as any).color);
                    }
                    if ((oldMat as any).map) {
                        newMat.map = (oldMat as any).map;
                    }
                    // Ensure the new material is not transparent by default
                    newMat.transparent = false;
                    return newMat;
                };

                if (Array.isArray(meshChild.material)) {
                    meshChild.material = meshChild.material.map(convertMaterial);
                } else {
                    meshChild.material = convertMaterial(meshChild.material);
                }
            }
        });

        // Make the human player (side 1) semi-transparent
        if (this.side === 1) {
            model.traverse((child) => {
                if ((child as THREE.Mesh).isMesh) {
                    const meshChild = child as THREE.Mesh;

                    // To prevent modifying the material shared with the other player,
                    // we clone it before making it transparent.
                    if (Array.isArray(meshChild.material)) {
                        meshChild.material = meshChild.material.map(mat => {
                            const newMat = mat.clone();
                            newMat.transparent = true;
                            newMat.opacity = HUMAN_PLAYER_OPACITY;
                            return newMat;
                        });
                    } else {
                        const newMat = meshChild.material.clone();
                        newMat.transparent = true;
                        newMat.opacity = HUMAN_PLAYER_OPACITY;
                        meshChild.material = newMat;
                    }
                }
            });
        }

        this.mixer = new THREE.AnimationMixer(model);
        // IMPORTANT: Use the animations from the original GLTF, not the cloned one.
        gltf.animations.forEach((clip) => {
            this.animationClips[clip.name] = clip;

        });

        // Add a listener for when animations finish.
        this.mixer.addEventListener('finished', (e) => {
            // If the finished animation was not set to loop, transition to IDLE.
            if (e.action.getClip().duration > 0 && e.action.loop !== THREE.LoopRepeat) {
                this.swing = 0;
                this.isInBackswing = false;
                if (this.swingType >= SERVE_MIN) {
                    this.swingType = SWING_NORMAL;
                }
                this.setState('IDLE');
            }
        });
    }

    public setState(newState: PlayerState) {
        if (this.state === newState) return;
        this.state = newState;

        switch (this.state) {
            case 'IDLE':
                this.isInBackswing = false;
                // Default to Fnormal for the idle animation.
                this.playAnimation('Default', true);
                break;
            case 'BACKSWING':
                // This state is managed by the backswing logic, no animation change needed here.
                break;
            // Other states are mainly for triggering one-shot animations,
            // which is handled directly in the swing/serve methods.
            // This switch can be expanded if more persistent states are needed.
            case 'SWING_DRIVE':
            case 'SWING_CUT':
                // These states are transient and will be immediately followed by IDLE
                // once the swing animation finishes, so no action is needed here.
                break;
        }
    }

    public playAnimation(name: string, loop = true) {
        if (!this.mixer) return;

        if (this.currentAction?.getClip()?.name === name && this.currentAction.isRunning()) {
            return;
        }
        const clip = this.animationClips[name];
        if (clip) {

            const newAction = this.mixer.clipAction(clip);
            newAction.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
            newAction.clampWhenFinished = !loop;

            if (this.currentAction) {
                this.currentAction.fadeOut(ANIMATION_FADE_DURATION);
            }
            newAction.reset().fadeIn(ANIMATION_FADE_DURATION).play();

            this.currentAction = newAction;
        } else {
            console.warn(`Animation clip not found: "${name}". Falling back to a default.`);
            // Determine fallback based on the first letter of the requested animation name.
            const fallbackName = name.startsWith('B') ? 'Bnormal' : 'Fnormal';
            const fallbackClip = this.animationClips[fallbackName];

            if (fallbackClip && name !== fallbackName) {

                // To avoid recursion if the fallback is *also* missing, we directly call clipAction.
                const newAction = this.mixer.clipAction(fallbackClip);
                newAction.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
                newAction.clampWhenFinished = !loop;

                if (this.currentAction) {
                    this.currentAction.fadeOut(ANIMATION_FADE_DURATION);
                }
                newAction.reset().fadeIn(ANIMATION_FADE_DURATION).play();

                this.currentAction = newAction;
            } else if (!fallbackClip) {
                console.error(`Default animation clips "Fnormal" or "Bnormal" not found!`);
            }
        }
    }

    public changeServeType() {
        if (this.swing > 0) return;
        if (this.swingType < SERVE_MIN) { this.swingType = SERVE_NORMAL; } else { this.swingType++; }
        if (this.swingType > SERVE_MAX) { this.swingType = SERVE_MIN; }
    }

    public canServe(ball: Ball): boolean {
        return (ball.status === BallStatus.TOSS_P1 && this.side === 1) || (ball.status === BallStatus.TOSS_P2 && this.side === -1);
    }

    public startServe(spinCategory: number) {
        if (this.swing > 0) return false;
        this.swingType = SERVE_NORMAL;
        this.swing = 1;
        const params = SERVEPARAM.find(p => p[0] === this.swingType);
        if (params) {
            this.spin.x = params[(spinCategory - 1) * 2 + 1];
            this.spin.y = params[(spinCategory - 1) * 2 + 2];
        } else {
            this.spin.x = 0;
            this.spin.y = 0;
        }
        this.playAnimation('Fcut', false);

        // Adjust timeScale for serve to match physics hit timing
        if (this.currentAction) {
            const swingParams = stype.get(this.swingType);
            if (swingParams) {
                const duration = this.currentAction.getClip().duration;
                const realTimeToHit = (swingParams.hitStart - 1) * TICK;
                if (realTimeToHit > 0) {
                    // Assume serve contact occurs at 50% of the animation duration.
                    // Since serve starts from 0%, we cover 50% of the duration.
                    const animDistance = duration * 0.5;
                    this.currentAction.timeScale = animDistance / realTimeToHit;
                }
            }
        }

        return true;
    }

    private determineSwingType(ball: Ball, _isForehand: boolean): number {
        this.spin.x = 0.0;
        let validSwings: number[] = [];

        // Clone ball for prediction to find the position at impact (when ball reaches player)
        const simBall = ball.clone();
        let simPlayerZ = this.mesh.position.z;
        const playerVelZ = this.velocity.z;
        const side = this.side;
        const MAX_PREDICT_FRAMES = 150; // 1.5 seconds max prediction
        let frames = 0;

        // Simulate forward until ball reaches player's Z plane
        while (frames < MAX_PREDICT_FRAMES) {
            // Update predicted player position (Linear prediction)
            simPlayerZ += playerVelZ * SHORT_SIMULATION_TIME_STEP;

            // Check if ball has reached or passed the player's Z plane
            if (side === 1 && simBall.mesh.position.z >= simPlayerZ) break;
            if (side === -1 && simBall.mesh.position.z <= simPlayerZ) break;

            const oldPos = simBall.mesh.position.clone();
            simBall._updatePhysics(SHORT_SIMULATION_TIME_STEP);
            simBall.checkCollision(oldPos);

            if (simBall.status === BallStatus.DEAD) break;
            frames++;
        }

        // Use the predicted position for zone logic
        const ballPos = simBall.mesh.position;



        // 1. Identify valid swings based on physics/geometry (Zone Logic v3)
        // Note: We use simBall (predicted) for position checks
        if (this.canHitBall(ball)) {
            const netTopY = TABLE_HEIGHT + NET_HEIGHT;
            const tableEndZ = TABLE_LENGTH / 2;
            const netZ = 0;
            const oppEndZ = -tableEndZ;

            // Boundaries
            // High Boundary: Line from Opponent End (Table Height) to Net Top (Net Top Y)
            const slopeHigh = (netTopY - TABLE_HEIGHT) / (netZ - oppEndZ);
            const highBoundaryY = slopeHigh * (ballPos.z - oppEndZ) + TABLE_HEIGHT;

            // Low Boundary: Line from Net Top (Net Top Y) to Own End (Table Height)
            const slopeLow = (TABLE_HEIGHT - netTopY) / (tableEndZ - netZ);
            const lowBoundaryY = slopeLow * (ballPos.z - netZ) + netTopY;

            // Far Cap: Horizontal line extending from High Boundary at Own End
            const farCapY = slopeHigh * (tableEndZ - oppEndZ) + TABLE_HEIGHT;

            // Determine Zone
            if (ballPos.z < tableEndZ) {
                // Near Zones
                if (ballPos.y >= highBoundaryY) {
                    // High Area
                    validSwings.push(SWING_SMASH, SWING_DRIVE);
                } else if (ballPos.y >= lowBoundaryY) {
                    // Near-Middle Area
                    validSwings.push(SWING_POKE, SWING_DRIVE, SWING_NORMAL);
                } else if (ballPos.y >= TABLE_HEIGHT) {
                    // Near-Low Area
                    validSwings.push(SWING_POKE, SWING_NORMAL);
                } else {
                    // Below Table Height (Invalid/Too Low) - Fallback to Normal
                    validSwings.push(SWING_NORMAL);
                }
            } else {
                // Far Zones
                if (ballPos.y >= farCapY) {
                    // High Area (Far-High)
                    validSwings.push(SWING_SMASH, SWING_DRIVE);
                } else if (ballPos.y >= lowBoundaryY) {
                    // Far-Middle Area
                    validSwings.push(SWING_CUT, SWING_DRIVE, SWING_NORMAL);
                } else {
                    // Far-Low Area
                    validSwings.push(SWING_CUT, SWING_DRIVE, SWING_NORMAL);
                }
            }

            // Fallback if no swings valid
            if (validSwings.length === 0) {
                validSwings.push(SWING_NORMAL);
            }
        } else {
            validSwings.push(SWING_NORMAL);
        }

        // 2. Select swing based on Player Type and Conditions (Deterministic)
        let selectedSwing = SWING_NORMAL;

        // Helper to check if a swing is valid
        const isValid = (s: number) => validSwings.includes(s);

        switch (this.playerType) {
            case PlayerType.PEN_ATTACK:
                // Penholder Fast Attack: Aggressive, favors Smash > Drive > Poke
                if (isValid(SWING_SMASH)) { selectedSwing = SWING_SMASH; }
                else if (isValid(SWING_DRIVE)) { selectedSwing = SWING_DRIVE; }
                else if (isValid(SWING_POKE)) { selectedSwing = SWING_POKE; }
                else { selectedSwing = SWING_NORMAL; }
                break;

            case PlayerType.PEN_DRIVE:
                // Penholder Drive: Powerful loops, favors Drive > Smash > Poke
                if (isValid(SWING_DRIVE)) { selectedSwing = SWING_DRIVE; }
                else if (isValid(SWING_SMASH)) { selectedSwing = SWING_SMASH; }
                else if (isValid(SWING_POKE)) { selectedSwing = SWING_POKE; }
                else { selectedSwing = SWING_NORMAL; }
                break;

            case PlayerType.SHAKE_DEFENCE:
                // Shakehand Defence: Cut (Chop) > Poke > Block/Normal
                if (isValid(SWING_CUT)) { selectedSwing = SWING_CUT; }
                else if (isValid(SWING_POKE)) { selectedSwing = SWING_POKE; }
                else if (isValid(SWING_BLOCK)) { selectedSwing = SWING_BLOCK; }
                else { selectedSwing = SWING_NORMAL; }

                break;

            case PlayerType.SHAKE_DRIVE:
            default:
                // Shakehand Drive: Balanced Attack, Drive > Smash > Poke
                if (isValid(SWING_DRIVE)) { selectedSwing = SWING_DRIVE; }
                else if (isValid(SWING_SMASH)) { selectedSwing = SWING_SMASH; }
                else if (isValid(SWING_POKE)) { selectedSwing = SWING_POKE; }
                else { selectedSwing = SWING_NORMAL; }
                break;
        }

        // Set spin based on selected swing
        if (selectedSwing === SWING_POKE) { this.spin.y = SPIN_POKE; }
        else if (selectedSwing === SWING_DRIVE) { this.spin.y = SPIN_DRIVE; }
        else if (selectedSwing === SWING_SMASH) { this.spin.y = SPIN_SMASH; }
        else if (selectedSwing === SWING_CUT) { this.spin.y = SPIN_CUT; }
        else { this.spin.y = SPIN_NORMAL; }

        return selectedSwing;
    }

    public getPredictedSwing(ball: Ball): { swingType: number, spinCategory: number } {
        const tmpBall = ball.clone();
        for (let i = 0; i < SHORT_SIMULATION_FRAMES_PREDICT; i++) {
            const oldPos = tmpBall.mesh.position.clone();
            tmpBall._updatePhysics(SHORT_SIMULATION_TIME_STEP);
            tmpBall.checkCollision(oldPos);
        }
        // Fix: Forehand is on the Right side.
        // P1 (Side 1, Face -Z): Right is +X. Ball > Player. (Px - Bx) < 0. (<0 * 1 < 0)
        // P2 (Side -1, Face +Z): Right is -X. Ball < Player. (Px - Bx) > 0. (>0 * -1 < 0)
        // So (Px - Bx) * Side < 0 implies Forehand.
        const isForehand = (this.mesh.position.x - tmpBall.mesh.position.x) * this.side < 0;
        const spinCategory = isForehand ? 3 : 1;
        const swingType = this.determineSwingType(tmpBall, isForehand);
        return { swingType, spinCategory };
    }

    public startSwing(ball: Ball, spinCategory: number) {
        if (this.swing > 0 || this.isInBackswing) return false;
        return this.startBackswing(ball, spinCategory);
    }

    public startBackswing(ball: Ball, spinCategory: number) {
        if (this.swing > 0 || this.isInBackswing) return false;

        const isForehand = spinCategory === 3;
        const tmpBall = ball.clone();
        for (let i = 0; i < SHORT_SIMULATION_FRAMES_SWING; i++) {
            const oldPos = tmpBall.mesh.position.clone();
            tmpBall._updatePhysics(SHORT_SIMULATION_TIME_STEP);
            tmpBall.checkCollision(oldPos);
        }
        this.swingType = this.determineSwingType(tmpBall, isForehand);
        let animationName: string;
        switch (this.swingType) {
            case SWING_DRIVE: animationName = 'Fdrive'; break;
            case SWING_SMASH: animationName = 'Fsmash'; break;
            case SWING_CUT: animationName = isForehand ? 'Fcut' : 'Bcut'; break;
            case SWING_POKE: animationName = isForehand ? 'Fpeck' : 'Bpeck'; break;
            case SWING_NORMAL:
            default: animationName = isForehand ? 'Fnormal' : 'Bnormal'; break;
        }



        this.setState('BACKSWING');
        this.isInBackswing = true;
        this.swing = 1;
        this.playAnimation(animationName, false);

        // Pause the animation at the peak of the backswing
        if (this.currentAction) {
            this.currentAction.paused = true;
            this.currentAction.timeScale = 1.0; // Reset timeScale
            // Estimate backswing peak at 40% of the animation. This is a guess.
            const backswingPeakTime = this.currentAction.getClip().duration * 0.4;
            this.currentAction.time = backswingPeakTime;
        }

        return true;
    }

    public updateBackswing(ball: Ball, spinCategory: number) {
        if (!this.isInBackswing) return;

        const isForehand = spinCategory === 3;
        const tmpBall = ball.clone();
        for (let i = 0; i < SHORT_SIMULATION_FRAMES_SWING; i++) {
            const oldPos = tmpBall.mesh.position.clone();
            tmpBall._updatePhysics(SHORT_SIMULATION_TIME_STEP);
            tmpBall.checkCollision(oldPos);
        }

        // Check if the side (Forehand/Backhand) has changed.
        // We infer the current side from the playing animation.
        const currentAnimName = this.currentAction ? this.currentAction.getClip().name : '';
        const isCurrentAnimForehand = currentAnimName.startsWith('F');

        // Calculate new swing type first to check if it changed
        const newSwingType = this.determineSwingType(tmpBall, isForehand);

        // If the side matches AND the swing type matches, we don't need to change anything.
        // This prevents flickering caused by re-rolling the probabilistic swing type every frame.
        // However, if the swing type changes (e.g. from Normal to Cut) due to better positioning/prediction, we MUST update.
        if (isForehand === isCurrentAnimForehand && newSwingType === this.swingType) {
            return;
        }

        let animationName: string;
        switch (newSwingType) {
            case SWING_DRIVE: animationName = 'Fdrive'; break;
            case SWING_SMASH: animationName = 'Fsmash'; break;
            case SWING_CUT: animationName = isForehand ? 'Fcut' : 'Bcut'; break;
            case SWING_POKE: animationName = isForehand ? 'Fpeck' : 'Bpeck'; break;
            case SWING_NORMAL:
            default: animationName = isForehand ? 'Fnormal' : 'Bnormal'; break;
        }



        // Update the animation
        this.swingType = newSwingType;
        this.playAnimation(animationName, false);

        // Pause the animation at the peak of the backswing
        if (this.currentAction) {
            this.currentAction.paused = true;
            this.currentAction.timeScale = 1.0; // Reset timeScale
            const backswingPeakTime = this.currentAction.getClip().duration * 0.4;
            this.currentAction.time = backswingPeakTime;
        }
    }

    public predictImpact(ball: Ball): { position: THREE.Vector3, time: number } | null {
        const swingParams = stype.get(this.swingType);
        if (!swingParams) return null;

        const framesToImpact = swingParams.hitStart - this.swing;
        if (framesToImpact <= 0) return null;

        const timeToImpact = framesToImpact * TICK;

        const simBall = ball.clone();
        for (let i = 0; i < framesToImpact; i++) {
            const oldPos = simBall.mesh.position.clone();
            simBall._updatePhysics(TICK);
            simBall.checkCollision(oldPos);
        }

        return { position: simBall.mesh.position.clone(), time: timeToImpact };
    }

    public startForwardswing(strength: number = 1.0, ball?: Ball) {
        if (!this.isInBackswing || !this.currentAction) return false;

        this.isInBackswing = false;

        // Adjust timeScale to match physics hit timing (hitStart - backswing)
        const swingParams = stype.get(this.swingType);
        if (swingParams && this.currentAction) {
            this.swing = swingParams.backswing;
            const duration = this.currentAction.getClip().duration;
            const realTimeToHit = (swingParams.hitStart - swingParams.backswing) * TICK;
            if (realTimeToHit > 0) {
                // Assume visual contact occurs at 65% of the animation clip duration.
                // We are resuming from the backswing peak at 40%.
                // So we need to cover 25% (0.65 - 0.40) of the duration in realTimeToHit seconds.
                const animDistance = duration * 0.25;
                this.currentAction.timeScale = animDistance / realTimeToHit;
            } else {
                this.currentAction.timeScale = 1.0;
            }
        }

        this.currentAction.paused = false;
        this.intendedShotStrength = strength;

        if (ball && !this.isAi) {
            const impact = this.predictImpact(ball);
            if (impact) {
                const swingParams = stype.get(this.swingType);
                const hitX = swingParams ? swingParams.hitX : 0.3;
                const hitY = swingParams ? swingParams.hitY : 0.0;

                const animName = this.currentAction.getClip().name;
                const isForehand = animName.startsWith('F');

                // Calculate target position
                // Player 1 (Side 1): Right is -X. Left is +X.
                // Player 2 (Side -1): Right is +X. Left is -X.
                // Forehand is Right hand (usually). Backhand is Left hand.

                // Offset from Player to Ball (Ball relative to Player)
                // P1 Forehand: Ball is at Player - hitX => Player = Ball + hitX
                // P1 Backhand: Ball is at Player + hitX => Player = Ball - hitX
                // P2 Forehand: Ball is at Player + hitX => Player = Ball - hitX
                // P2 Backhand: Ball is at Player - hitX => Player = Ball + hitX

                const sideSign = this.side;
                const handSign = isForehand ? 1 : -1;
                // We want Player position relative to Ball.
                // P1 (Side 1): Right is +X. FH (Right) -> Player = Ball - hitX.
                // P2 (Side -1): Right is -X. FH (Right) -> Player = Ball + hitX.
                // Formula: -hitX * handSign * sideSign
                const offsetX = -hitX * handSign * sideSign;

                // Depth: Ball is in front.
                // P1 (Face -Z): Ball at Player - hitY => Player = Ball + hitY
                // P2 (Face +Z): Ball at Player + hitY => Player = Ball - hitY
                const offsetZ = hitY * sideSign;

                this.autoAssistTarget.copy(impact.position);
                this.autoAssistTarget.x += offsetX;
                this.autoAssistTarget.z += offsetZ;
                this.autoAssistActive = true;
                const animTime = this.currentAction ? this.currentAction.time : 0;
                console.log(`[SwingTiming] Forwardswing Started: AnimTime=${animTime.toFixed(3)}s, SwingCount=${this.swing}`);
                console.log(`[AutoAssist] Start: Target=(${this.autoAssistTarget.x.toFixed(3)}, ${this.autoAssistTarget.z.toFixed(3)}), Current=(${this.mesh.position.x.toFixed(3)}, ${this.mesh.position.z.toFixed(3)})`);
            }
        }

        // The rest of the swing logic is handled by _updateSwing
        return true;
    }

    public canHitBall(ball: Ball): boolean {
        if (this.side === 1) { return ball.status === BallStatus.RALLY_TO_HUMAN; }
        else { return ball.status === BallStatus.RALLY_TO_AI; }
    }

    public canInitiateSwing(ball: Ball): boolean {
        const status = ball.status;
        if (this.side === 1) { return status === BallStatus.RALLY_TO_HUMAN || status === BallStatus.IN_PLAY_TO_HUMAN; }
        else { return status === BallStatus.RALLY_TO_AI || status === BallStatus.IN_PLAY_TO_AI; }
    }

    public hitBall(ball: Ball) {
        if (this.canServe(ball)) {
            const velocity = ball.targetToVS(this, this.targetPosition, SERVE_HIT_LEVEL, this.spin);
            ball.hit(velocity, this.spin);
            ball.justHitBySide = this.side;
        } else if (this.canHitBall(ball)) {
            // Determine Shot Stats Key
            const animName = this.currentAction ? this.currentAction.getClip().name : '';
            const isForehand = animName.startsWith('F');
            const handPrefix = isForehand ? 'F_' : 'B_';
            let swingName = 'NORMAL';
            switch (this.swingType) {
                case SWING_DRIVE: swingName = 'DRIVE'; break;
                case SWING_SMASH: swingName = 'SMASH'; break;
                case SWING_CUT: swingName = 'CUT'; break;
                case SWING_POKE: swingName = 'POKE'; break;
                case SWING_BLOCK: swingName = 'BLOCK'; break;
                default: swingName = 'NORMAL'; break;
            }
            const statKey = handPrefix + swingName;
            const stats = this.attributes.shotStats[statKey] || { speed: 1.0, precision: 0.1, spin: 1.0 };

            // Calculate Player Max Speed for this swing
            const baseMaxSpeed = SWING_MAX_SPEEDS[statKey] || 20.0;
            const playerMaxSpeed = baseMaxSpeed * stats.speed;

            // Apply AI Level Multipliers
            let speedMultiplier = 1.0;
            let spinMultiplier = 1.0;

            if (this.isAi) {
                switch (this.level) {
                    case AILevel.EASY:
                        speedMultiplier = 0.7;
                        spinMultiplier = 0.6;
                        break;
                    case AILevel.NORMAL:
                        speedMultiplier = 0.85;
                        spinMultiplier = 0.8;
                        break;
                    case AILevel.HARD:
                        speedMultiplier = 1.0;
                        spinMultiplier = 1.0;
                        break;
                }
            }

            // Apply Spin Multiplier from Stats AND AI Level
            this.spin.x *= stats.spin * spinMultiplier;
            this.spin.y *= stats.spin * spinMultiplier;

            // Calculate velocity with the player's max speed cap
            // We apply the speedMultiplier to the max speed to limit the "power" of the shot
            let velocity = ball.calculateRallyHitVelocity(this.targetPosition, this.spin, playerMaxSpeed);

            // Apply shot strength if it's not a full power shot
            // We also combine the AI Level speed multiplier here to ensure the ball follows a valid trajectory
            // but effectively "slower" (higher arc) if the multiplier is < 1.0.
            let shotStrength = this.intendedShotStrength * speedMultiplier;

            // Ensure shotStrength doesn't drop too low to be playable, but 0.7 is fine.
            if (shotStrength < 1.0) {
                const horizontalVelocity = new THREE.Vector2(velocity.x, velocity.z);
                const currentSpeed = horizontalVelocity.length();
                const targetSpeed = currentSpeed * shotStrength;

                const adjustedVelocity = ball.calculateVelocityForHorizontalSpeed(this.targetPosition, targetSpeed, this.spin);
                if (adjustedVelocity) {
                    velocity = adjustedVelocity;
                }
            }

            // Apply error based on position for both AI and Human players
            this.addError(velocity, ball, stats.precision);
            ball.hit(velocity, this.spin);
            ball.justHitBySide = this.side;

            const animTime = this.currentAction ? this.currentAction.time : 0;
            const duration = this.currentAction ? this.currentAction.getClip().duration : 0;
            console.log(`[SwingTiming] Ball Hit! AnimTime=${animTime.toFixed(3)}s (Progress: ${(animTime / duration * 100).toFixed(1)}%), SwingCount=${this.swing}, Duration=${duration.toFixed(3)}s`);

            console.log(`[Player] Hit Ball at: X=${ball.mesh.position.x.toFixed(3)}, Y=${ball.mesh.position.y.toFixed(3)}, Z=${ball.mesh.position.z.toFixed(3)}, PlayerPos=(${this.mesh.position.x.toFixed(3)}, ${this.mesh.position.y.toFixed(3)}, ${this.mesh.position.z.toFixed(3)}), Anim=${animName}, Key=${statKey}, Speed=${stats.speed}, Spin=${stats.spin}, Prec=${stats.precision}`);
            const afterSwingPenalty = velocity.length();
            this.addStatus(-afterSwingPenalty);
        }

    }

    private isOpponentHit(ball: Ball): boolean {
        const status = ball.status;
        const side = this.side;
        if ((status === BallStatus.RALLY_TO_AI && side === -1) || (status === BallStatus.IN_PLAY_TO_HUMAN && side === 1)) { return true; }
        if ((status === BallStatus.RALLY_TO_HUMAN && side === -1) || (status === BallStatus.IN_PLAY_TO_AI && side === 1)) { return true; }
        return false;
    }

    public predictOptimalPlayerPosition(ball: Ball): { position: THREE.Vector3; isBounceHit: boolean; trajectory: THREE.Vector3[]; hitIndex: number; } {
        const simBall = ball.clone();
        const trajectory: THREE.Vector3[] = [];
        let maxHeight = PREDICTION_INVALID_HEIGHT;
        const peakPosition = new THREE.Vector3();
        let hitIndex = -1;
        for (let i = 0; i < PREDICTION_MAX_FRAMES; i++) {
            trajectory.push(simBall.mesh.position.clone());
            if ((simBall.status === BallStatus.RALLY_TO_HUMAN && this.side === 1) || (simBall.status === BallStatus.RALLY_TO_AI && this.side === -1)) {
                if (simBall.mesh.position.y > maxHeight) {
                    if (Math.abs(simBall.mesh.position.z) < TABLE_LENGTH / 2 + 1.0 && Math.abs(simBall.mesh.position.z) > TABLE_LENGTH / 2 - 0.5) {
                        maxHeight = simBall.mesh.position.y;
                        peakPosition.copy(simBall.mesh.position);
                        hitIndex = i;
                    }
                }
            }
            const oldPos = simBall.mesh.position.clone();
            simBall._updatePhysics(PREDICTION_TIME_STEP);
            simBall.checkCollision(oldPos);
            if (simBall.status < 0) { break; }
        }
        if (hitIndex !== -1) {
            return { position: peakPosition, isBounceHit: true, trajectory, hitIndex };
        } else {
            const fallbackPosition = new THREE.Vector3(0, 0, this.side * (TABLE_LENGTH / 2 + PLAYER_FALLBACK_Z_OFFSET));
            return { position: fallbackPosition, isBounceHit: false, trajectory, hitIndex: -1 };
        }
    }

    private shouldAutoMove(): boolean {
        if (this.swing <= 0) { return false; }
        const swingParams = stype.get(this.swingType);
        if (!swingParams) { return false; }
        return this.swing > swingParams.backswing && this.swing < swingParams.hitStart;
    }

    public autoMove(ball: Ball) {
        if (!this.canHitBall(ball)) { this.velocity.lerp(new THREE.Vector3(0, 0, 0), PLAYER_VELOCITY_LERP_FACTOR); return; }
        const prediction = this.predictOptimalPlayerPosition(ball);
        if (!prediction || !prediction.position) { this.velocity.lerp(new THREE.Vector3(0, 0, 0), PLAYER_VELOCITY_LERP_FACTOR); return; }
        const targetPosition = prediction.position;
        this.predictedHitPosition.set(targetPosition.x, targetPosition.z);
        const direction = new THREE.Vector3(targetPosition.x - this.mesh.position.x, 0, targetPosition.z - this.mesh.position.z);
        const distance = direction.length();
        if (distance < AUTO_MOVE_DISTANCE_THRESHOLD) { this.velocity.lerp(new THREE.Vector3(0, 0, 0), PLAYER_VELOCITY_LERP_FACTOR); return; }

        const baseMaxSpeed = this.isOpponentHit(ball) ? this.RALLY_MAX_SPEED : this.POSITIONING_MAX_SPEED;
        const maxSpeed = baseMaxSpeed * this.attributes.runSpeed;

        let targetVelocity = direction.normalize().multiplyScalar(maxSpeed);

        const acceleration = this.MOVEMENT_ACCELERATION * this.attributes.acceleration;
        this.velocity.lerp(targetVelocity, acceleration);
    }

    private _updateSwing(ball: Ball) {
        if (this.swing <= 0) return;

        // Do not update the swing counter if we are in the backswing phase (animation is paused)
        if (this.isInBackswing) return;

        const swingParams = stype.get(this.swingType);
        if (!swingParams) { this.swing = 0; return; }

        if (this.canServe(ball)) {
            this.swing++;
        } else {
            if (this.swingType >= SERVE_MIN && swingParams.toss > 0 && this.swing === swingParams.toss) {
                ball.toss(this, swingParams.tossV);
            }
            this.swing++;
        }
        if (this.swing >= swingParams.hitStart && this.swing <= swingParams.hitEnd) { this.hitBall(ball); }
        if (this.swing >= swingParams.swingLength) {
            this.swing = 0; // Still need to reset swing here for safety, but state change is handled by event.
        }
    }

    private _updateMovement(deltaTime: number, ball: Ball, game: Game) {
        if (!this.isAi) {
            let manualMove = false;
            // C++ inhibits manual mouse-to-position movement during the forward swing (Auto-Assist phase).
            // This prevents the player from jumping around while the assist is trying to steer them.
            if (inputManager.isPointerLocked && !this.autoAssistActive) {
                const movement = inputManager.getMouseMovement();
                if (movement.x !== 0 || movement.y !== 0) {
                    // C++ HumanController::KeyCheck uses winWidth/40 and winHeight/40.
                    // Use C++ default 640x480 reference scale so sensitivity doesn't drop on high-res monitors.
                    const scaleX = 640 / 40; // 16
                    const scaleZ = 480 / 40; // 12
                    this.velocity.x = (movement.x / scaleX) * this.side;
                    this.velocity.z = (movement.y / scaleZ) * this.side;
                    manualMove = true;
                }
            }
            if (!manualMove) {
                if (this.shouldAutoMove()) { this.autoMove(ball); }
                else { this.velocity.lerp(new THREE.Vector3(0, 0, 0), PLAYER_VELOCITY_LERP_FACTOR); }
            }

            if (this.autoAssistActive) {
                const swingParams = stype.get(this.swingType);
                const framesToImpact = swingParams ? swingParams.hitStart - this.swing : 0;

                // C++ AutoMove guard: simulate ball forward first, then check if tmpBall is in the hittable state
                if (swingParams && framesToImpact > 0) {
                    // Simulate ball position 'framesToImpact' frames into the future (C++ uses tmpBall->Move())
                    const tmpBall = ball.clone();
                    for (let i = 0; i < framesToImpact; i++) {
                        const oldPos = tmpBall.mesh.position.clone();
                        tmpBall._updatePhysics(TICK);
                        tmpBall.checkCollision(oldPos);
                    }
                    if (this.canHitBall(tmpBall)) {
                        const futureBallPos = tmpBall.mesh.position;

                        // Determine forehand/backhand to get the hit point offset (C++: hitpointX)
                        const animName = this.currentAction ? this.currentAction.getClip().name : '';
                        const isForehand = animName.startsWith('F');
                        const hitX = swingParams.hitX;
                        // C++: hitpointX = m_swingSide ? m_x[0]+0.3*m_side : m_x[0]-0.3*m_side
                        // isForehand == m_swingSide (true), so:
                        // FH: hitpointX = playerX + hitX * side  →  futureBall - hitpointX = futureBall - playerX - hitX*side
                        // BH: hitpointX = playerX - hitX * side
                        const hitpointOffsetX = isForehand ? hitX * this.side : -hitX * this.side;

                        // C++: xdiff = tmpBall.X[0] - (hitpointX + m_v[0] * frames * TICK)
                        //            = futureBall.x - (playerX + hitpointOffset + vx * frames * TICK)
                        const frames = framesToImpact;
                        const xdiff = futureBallPos.x - (this.mesh.position.x + hitpointOffsetX + this.velocity.x * frames * TICK);
                        // C++: ydiff = tmpBall.X[1] - (m_x[1] + m_v[1] * frames * TICK)
                        const zdiff = futureBallPos.z - (this.mesh.position.z + this.velocity.z * frames * TICK);

                        // C++: vxdiff = xdiff / TICK / frames
                        const CLAMP_V = 2.0;
                        const difficultyDivisor = (this.isAi ? (this.level + 1) : 1);

                        let vxdiff = xdiff / TICK / frames;
                        if (vxdiff > CLAMP_V) vxdiff = CLAMP_V;
                        else if (vxdiff < -CLAMP_V) vxdiff = -CLAMP_V;
                        this.velocity.x += vxdiff / difficultyDivisor;

                        // C++: Z (ydiff) only corrected if |ydiff| > 0.3
                        if (Math.abs(zdiff) > 0.3) {
                            let vzdiff = zdiff / TICK / frames;
                            if (vzdiff > CLAMP_V) vzdiff = CLAMP_V;
                            else if (vzdiff < -CLAMP_V) vzdiff = -CLAMP_V;
                            this.velocity.z += vzdiff / difficultyDivisor;
                        }
                    }
                }

                if (swingParams && this.swing >= swingParams.hitStart) {
                    this.autoAssistActive = false;
                }
                if (ball.status === BallStatus.DEAD || ball.justHitBySide === this.side) {
                    this.autoAssistActive = false;
                }
            }


        } else {
            if (this.aiController) { this.aiController.update(deltaTime, game); }
        }
        this.mesh.position.add(this.velocity.clone().multiplyScalar(deltaTime));
        const halfArenaX = AREAXSIZE / 2;
        if (this.mesh.position.x < -halfArenaX) { this.mesh.position.x = -halfArenaX; this.velocity.x = 0; }
        if (this.mesh.position.x > halfArenaX) { this.mesh.position.x = halfArenaX; this.velocity.x = 0; }
        const halfTableZ = TABLE_LENGTH / 2;
        const minZFromNet = 0.3; // Relaxed boundary to allow reaching net-side balls during rally

        // During serve, the server must stay behind the end line.
        // We check ball status and swing type to determine if the player is serving.
        const isServer = game.getService() === this.side;
        const isServePhase = ball.status === BallStatus.WAITING_FOR_SERVE ||
            ball.status === BallStatus.TOSS_P1 ||
            ball.status === BallStatus.TOSS_P2;
        const isServing = isServer && (isServePhase || this.swingType >= SERVE_MIN);

        const currentMinZ = isServing ? halfTableZ : minZFromNet;

        if (this.side === 1) {
            if (this.mesh.position.z < currentMinZ) { this.mesh.position.z = currentMinZ; this.velocity.z = 0; }
            if (this.mesh.position.z > AREAYSIZE) { this.mesh.position.z = AREAYSIZE; this.velocity.z = 0; }
        } else {
            if (this.mesh.position.z > -currentMinZ) { this.mesh.position.z = -currentMinZ; this.velocity.z = 0; }
            if (this.mesh.position.z < -AREAYSIZE) { this.mesh.position.z = -AREAYSIZE; this.velocity.z = 0; }
        }
    }

    private addError(v: THREE.Vector3, ball: Ball, precision: number = 0.1) {
        const playerPos = this.mesh.position;
        const ballPos = ball.mesh.position;

        // Determine swing properties for offset calculation
        const animName = this.currentAction ? this.currentAction.getClip().name : '';
        const isForehand = animName.startsWith('F');
        const swingParams = stype.get(this.swingType);
        const hitX = swingParams ? swingParams.hitX : 0.3;
        const hitY = swingParams ? swingParams.hitY : 0.0;

        const sideSign = this.side;
        const handSign = isForehand ? 1 : -1;

        // Calculate optimal player position relative to ball
        // Formula from startForwardswing:
        // offsetX = -hitX * handSign * sideSign
        // offsetZ = hitY * sideSign
        // Optimal Player = Ball + Offset
        const offsetX = -hitX * handSign * sideSign;
        const offsetZ = hitY * sideSign;

        const idealPlayerX = ballPos.x + offsetX;
        const idealPlayerZ = ballPos.z + offsetZ;

        // Calculate difference between actual and ideal
        const xDiffRaw = playerPos.x - idealPlayerX;
        const zDiffRaw = playerPos.z - idealPlayerZ;

        // Normalize by sensitivity
        const xDiff = Math.abs(xDiffRaw) / AI_ERROR_POSITION_SENSITIVITY;
        const yDiff = Math.abs(zDiffRaw) / AI_ERROR_POSITION_SENSITIVITY;

        console.log(`[Player.addError] xDiff=${xDiff.toFixed(3)}, yDiff=${yDiff.toFixed(3)} (Raw: dx=${xDiffRaw.toFixed(3)}, dz=${zDiffRaw.toFixed(3)})`);

        let radDiff = Math.hypot(xDiff * (1 + Math.abs(ball.spin.x)), yDiff * (1 + Math.abs(ball.spin.y)));

        let maxErrorRad = Math.PI / 12; // Default Normal

        if (!this.isAi) {
            maxErrorRad = Math.PI / 12; // Fixed for Human Player (Normal equivalent)
        } else if (this.level === AILevel.EASY) {
            maxErrorRad = Math.PI / 10; // 18 degrees
        } else if (this.level === AILevel.HARD) {
            maxErrorRad = 0.01;   // ~0.6 degrees
        }

        // Apply Precision Modifier from Player Stats
        const precisionFactor = precision / 0.1;
        maxErrorRad *= precisionFactor;

        // Calculate Total Error based on Status
        // Formula: base + (max - base) * (1 - status/max)
        const statusFactor = 1.0 - (this.status / this.statusMax);
        const currentErrorRad = maxErrorRad * statusFactor;

        // Scale error by position difficulty (radDiff)
        // Clamp the positional error to avoid wild misses (max 0.1 rad ~ 6 degrees)
        const positionError = Math.min(0.1, radDiff * 0.05);
        const totalErrorRad = currentErrorRad + positionError;

        const vl = v.length();
        if (vl === 0) return;
        const n1 = new THREE.Vector3();
        const n2 = new THREE.Vector3();
        const vNorm = v.clone().normalize();
        let nonParallel = new THREE.Vector3(1, 0, 0);
        if (Math.abs(vNorm.x) > 0.9) { nonParallel = new THREE.Vector3(0, 1, 0); }
        n1.crossVectors(vNorm, nonParallel).normalize();
        n2.crossVectors(vNorm, n1).normalize();
        const radRand = Math.random() * 2 * Math.PI;
        const errorMagnitude = vl * Math.tan(totalErrorRad);
        const errorVector = n1.multiplyScalar(Math.cos(radRand)).add(n2.multiplyScalar(Math.sin(radRand))).multiplyScalar(errorMagnitude);
        v.add(errorVector);
    }

    public addStatus(diff: number) {
        this.status += diff;
        if (this.status > this.statusMax) { this.status = this.statusMax; }
        if (this.status < 1) { this.status = 1; }
    }

    public resetStatus() {
        this.status = this.statusMax;
    }

    private getAccelLimit(): number {
        // Convert per-frame ACCEL_LIMIT to per-second acceleration (m/s^2)
        // ACCEL_LIMIT is defined per frame (TICK seconds). To get a limit for velocity change per second,
        // we divide by TICK. This matches the original C++ behavior where the limit is applied per frame.
        const frameLimit = (level: AILevel) => {
            switch (level) {
                case AILevel.EASY: return ACCEL_LIMIT[3]; // 0.5 per frame
                case AILevel.NORMAL: return ACCEL_LIMIT[1]; // 0.7 per frame
                case AILevel.HARD: return Infinity; // No limit for Hard
                default: return ACCEL_LIMIT[1];
            }
        };
        // Convert frame limit to per-second acceleration
        const limitPerFrame = frameLimit(this.level);
        return limitPerFrame / TICK;
    }

    public update(deltaTime: number, ball: Ball, game: Game) {
        this.prevVelocity.copy(this.velocity);
        this._updateSwing(ball);
        this._updateMovement(deltaTime, ball, game);
        if (this.mixer) {
            this.mixer.update(deltaTime);
        }

        let fatigueMultiplier = 1.0;
        if (this.isAi) {
            if (this.level === AILevel.EASY) fatigueMultiplier = 3.0;
            else if (this.level === AILevel.NORMAL) fatigueMultiplier = 2.0;
        }

        const swingParams = stype.get(this.swingType);
        if (swingParams) {
            if (this.swing > swingParams.backswing) { this.addStatus(SWING_PENALTY * fatigueMultiplier); }
        }
        if (this.velocity.length() > RUN_SPEED * this.attributes.runSpeed) { this.addStatus(RUN_PENALTY * fatigueMultiplier); }
        if (this.velocity.length() < WALK_SPEED * this.attributes.walkSpeed) { this.addStatus(WALK_BONUS); }
        if (this.velocity.distanceTo(this.prevVelocity) / deltaTime > this.getAccelLimit()) { this.addStatus(ACCEL_PENALTY); }
        if (ball.status === BallStatus.DEAD || ball.status === BallStatus.WAITING_FOR_SERVE) { this.resetStatus(); }
    }
}
