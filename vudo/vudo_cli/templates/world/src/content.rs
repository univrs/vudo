//! The cube's [`Content`]: one gold cube on a teal ground plane, an orbit
//! camera, one directional light. Everything else is the shared runtime.

use spirit_runtime::camera::Camera;
use spirit_runtime::input::{kind, Event};
use spirit_runtime::log::{LogRecord, VERSION_1};
use spirit_runtime::status::{NOT_FOUND, SUCCESS};
use spirit_runtime::{mesh, Content, Gpu, Keys};
use world_kernel::render::{presentation_translation, IDENTITY_ROTATION, LIGHT_DIRECTIONAL};
use world_kernel::{
    EntityId, EntityStyle, InputRecord, PacketParams, RenderItem, RenderLight, World, WorldPosA,
};

use crate::input::velocity;
use crate::sim::{self, CUBE};

/// GPU handles created by `init`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RenderHandles {
    /// Cube mesh.
    pub cube_mesh: u32,
    /// Ground mesh.
    pub ground_mesh: u32,
    /// Cube material.
    pub cube_material: u32,
    /// Ground material.
    pub ground_material: u32,
}

/// The cube Spirit's presentation state.
pub struct Cube {
    camera: Camera,
    render: Option<RenderHandles>,
    ground: [RenderItem; 1],
    sun: [RenderLight; 1],
    eye: [f32; 3],
    focus: Option<EntityId>,
}

impl Cube {
    /// The orbit camera.
    pub fn camera_state(&self) -> &Camera {
        &self.camera
    }

    /// Handles, if `init` could create them.
    pub fn render_handles(&self) -> Option<RenderHandles> {
        self.render
    }
}

impl Content for Cube {
    const LOG_VERSION: u16 = VERSION_1;

    fn new_world() -> World {
        sim::new_world()
    }

    /// Tick 1 spawns the cube at (0, 0.5, 0).
    fn genesis() -> LogRecord {
        let p = sim::SPAWN_POSITION;
        LogRecord::spawn(1, [p.x.raw(), p.y.raw(), p.z.raw()])
    }

    fn inputs(rec: &LogRecord) -> Vec<InputRecord> {
        sim::inputs(rec)
    }

    fn new(_: &World) -> Self {
        Cube {
            camera: Camera::default(),
            render: None,
            ground: [RenderItem {
                mesh: 0,
                material: 0,
                translation: [0.0; 3],
                rotation: IDENTITY_ROTATION,
                scale: [GROUND_SCALE.0, GROUND_SCALE.1, GROUND_SCALE.2],
            }],
            sun: [RenderLight {
                kind: LIGHT_DIRECTIONAL,
                color_rgba8: SUN_RGBA8,
                vector: [SUN_DIR.0, SUN_DIR.1, SUN_DIR.2],
                intensity: look::SUN_INTENSITY,
                range: 0.0,
            }],
            eye: [0.0; 3],
            focus: None,
        }
    }

    /// Held keys become `SetVelocity(cube, v)` on every tick.
    fn command(&mut self, _: &World, keys: &Keys, tick: u64) -> LogRecord {
        LogRecord::set_velocity(tick, CUBE, velocity(keys))
    }

    fn event(&mut self, _: &World, ev: &Event) {
        match ev.kind {
            kind::POINTER_MOVE => self.camera.pointer_move(ev.x, ev.y),
            kind::BUTTON_DOWN => self.camera.button_down(ev.code),
            kind::BUTTON_UP => self.camera.button_up(Some(ev.code)),
            kind::WHEEL => self.camera.wheel(ev.y),
            kind::FOCUS if ev.x == 0 => self.camera.button_up(None),
            _ => {}
        }
    }

    fn create_resources(&mut self, gpu: &mut dyn Gpu) -> Result<(), i32> {
        let cube_mesh = gpu.mesh(&mesh::cube())?;
        let ground_mesh = gpu.mesh(&mesh::ground())?;
        let cube_material = gpu.material(&material(CUBE_RGBA8, CUBE_PBR))?;
        let ground_material = gpu.material(&material(GROUND_RGBA8, GROUND_PBR))?;
        self.ground[0].mesh = ground_mesh;
        self.ground[0].material = ground_material;
        self.render = Some(RenderHandles {
            cube_mesh,
            ground_mesh,
            cube_material,
            ground_material,
        });
        Ok(())
    }

    fn packet(
        &mut self,
        world: &World,
        alpha: f32,
        aspect: f32,
        frame_id: u64,
    ) -> PacketParams<'_> {
        let r = self.render.expect("packet() is only called with resources");
        let target = match world.state().body(CUBE) {
            Ok(cur) => {
                let prev = world.previous_state().body(CUBE).ok();
                presentation_translation(prev.map(|b| b.position), cur.position, alpha, [0; 3])
            }
            Err(_) => [0.0; 3],
        };
        self.eye = self.camera.eye(target);
        PacketParams {
            frame_id,
            camera_sector: [0; 3],
            view: self.camera.view(target),
            projection: Camera::projection(aspect),
            alpha,
            entity: EntityStyle {
                mesh: r.cube_mesh,
                material: r.cube_material,
                scale: [1.0; 3],
            },
            extra_items: &self.ground,
            lights: &self.sun,
            spatial: None,
        }
    }

    fn camera(&self) -> WorldPosA {
        let raw = self.eye.map(|v| (f64::from(v) * 65536.0).round() as i128);
        WorldPosA::from_total_raw(raw).unwrap_or(WorldPosA::ORIGIN)
    }

    /// The orbit camera always targets the cube; focusing it is accepted.
    fn set_focus(&mut self, world: &World, entity: Option<EntityId>) -> i32 {
        match entity {
            Some(e) if world.state().body(e).is_err() => NOT_FOUND,
            _ => {
                self.focus = entity;
                SUCCESS
            }
        }
    }

    fn focus(&self) -> Option<EntityId> {
        self.focus
    }

    fn restored(&mut self, world: &World) {
        if self.focus.is_some_and(|e| world.state().body(e).is_err()) {
            self.focus = None;
        }
    }
}

// The world.dol `cube.look` table (presentation only, never hashed).
use crate::world_dol::look;

/// sRGB bytes → opaque RGBA8.
const fn rgb(c: (u8, u8, u8)) -> u32 {
    mesh::rgba8(c.0, c.1, c.2)
}

/// Cube colour (`cube.look.cube_rgb`).
const CUBE_RGBA8: u32 = rgb(look::CUBE_RGB);
/// Cube (metallic, roughness).
const CUBE_PBR: (u8, u8) = look::CUBE_MATERIAL;
/// Ground colour (`cube.look.ground_rgb`).
const GROUND_RGBA8: u32 = rgb(look::GROUND_RGB);
/// Ground (metallic, roughness).
const GROUND_PBR: (u8, u8) = look::GROUND_MATERIAL;
/// Sun colour (`cube.look.sun_rgb`).
const SUN_RGBA8: u32 = rgb(look::SUN_RGB);
/// Ground scale (`cube.look.ground_scale`).
const GROUND_SCALE: (f32, f32, f32) = look::GROUND_SCALE;
/// Sun direction (`cube.look.sun_direction`).
const SUN_DIR: (f32, f32, f32) = look::SUN_DIRECTION;

/// A material from a colour and (metallic, roughness).
fn material(rgba8: u32, (metallic, roughness): (u8, u8)) -> [u32; 6] {
    mesh::material(rgba8, metallic, roughness)
}
