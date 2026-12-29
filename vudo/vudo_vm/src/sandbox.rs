//! VUDO VM Sandbox - Isolated WASM Execution Environment
//!
//! This module implements the core Sandbox abstraction for VUDO VM, providing
//! secure, resource-limited execution of WASM modules (Spirits).
//!
//! Based on: ontology/prospective/vudo-vm/genes/sandbox.dol v0.1.0

use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use wasmtime::*;

use crate::capability::CapabilitySet;
use crate::host::{CreditBackend, NetworkBackend, StorageBackend};
use crate::linker::{create_linker, HostState};
use crate::world::WorldHost;

// ═══════════════════════════════════════════════════════════════════════════
// CONSTANTS
// ═══════════════════════════════════════════════════════════════════════════

pub const DEFAULT_MEMORY_BYTES: u64 = 67_108_864; // 64 MB
pub const DEFAULT_CPU_QUOTA: f64 = 0.1; // 10%
pub const DEFAULT_MAX_FUEL: u64 = 1_000_000_000; // 1 billion
pub const DEFAULT_MAX_DURATION_SECS: u64 = 30; // 30 seconds
pub const MAX_SANDBOX_MEMORY: u64 = 1_073_741_824; // 1 GB
pub const MAX_MODULE_SIZE: usize = 104_857_600; // 100 MB

// ═══════════════════════════════════════════════════════════════════════════
// SANDBOX STATE
// ═══════════════════════════════════════════════════════════════════════════

/// Represents the lifecycle state of a sandbox.
///
/// State transitions follow a defined state machine:
/// - Initializing: Loading WASM and validating
/// - Ready: Module validated, awaiting execution
/// - Running: Currently executing
/// - Paused: Fuel exhausted, awaiting refuel
/// - Terminated: Clean shutdown
/// - Failed: Unrecoverable error occurred
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SandboxState {
    Initializing,
    Ready,
    Running,
    Paused,
    Terminated,
    Failed,
}

// ═══════════════════════════════════════════════════════════════════════════
// ERRORS
// ═══════════════════════════════════════════════════════════════════════════

/// Enumerates possible sandbox execution failures.
///
/// Each error type maps to a specific failure mode:
/// - OutOfMemory: Exceeded memory_bytes limit
/// - CpuQuotaExceeded: Exceeded cpu_quota limit
/// - CapabilityDenied: Attempted operation without permission
/// - WasmTrap: WASM runtime trap (invalid memory access, etc.)
/// - Timeout: Exceeded max_duration limit
/// - InvalidModule: WASM module failed validation
#[derive(Debug, Clone)]
pub enum SandboxError {
    OutOfMemory,
    CpuQuotaExceeded,
    CapabilityDenied(String),
    WasmTrap(String),
    Timeout,
    InvalidModule(String),
    RuntimeError(String),
    FunctionNotFound(String),
}

impl std::fmt::Display for SandboxError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SandboxError::OutOfMemory => write!(f, "Out of memory"),
            SandboxError::CpuQuotaExceeded => write!(f, "CPU quota exceeded"),
            SandboxError::CapabilityDenied(msg) => write!(f, "Capability denied: {}", msg),
            SandboxError::WasmTrap(msg) => write!(f, "WASM trap: {}", msg),
            SandboxError::Timeout => write!(f, "Execution timeout"),
            SandboxError::InvalidModule(msg) => write!(f, "Invalid module: {}", msg),
            SandboxError::RuntimeError(msg) => write!(f, "Runtime error: {}", msg),
            SandboxError::FunctionNotFound(msg) => write!(f, "Function not found: {}", msg),
        }
    }
}

impl std::error::Error for SandboxError {}

// ═══════════════════════════════════════════════════════════════════════════
// RESOURCE LIMITS
// ═══════════════════════════════════════════════════════════════════════════

/// ResourceLimits define the boundaries of sandbox execution.
///
/// - memory_bytes: Maximum WASM linear memory
/// - cpu_quota: Fraction of CPU time (0.0 to 1.0)
/// - max_fuel: wasmtime fuel units before pause
/// - max_duration: Wall-clock timeout
/// - max_table_elements: WASM table size limit
/// - max_instances: Number of module instances
///
/// These limits implement the "capability-bounded substrate"
/// principle from the VUDO architecture.
#[derive(Debug, Clone)]
pub struct ResourceLimits {
    pub memory_bytes: u64,
    pub cpu_quota: f64,
    pub max_fuel: u64,
    pub max_duration: Duration,
    pub max_table_elements: u32,
    pub max_instances: u32,
}

impl Default for ResourceLimits {
    fn default() -> Self {
        Self {
            memory_bytes: DEFAULT_MEMORY_BYTES,
            cpu_quota: DEFAULT_CPU_QUOTA,
            max_fuel: DEFAULT_MAX_FUEL,
            max_duration: Duration::from_secs(DEFAULT_MAX_DURATION_SECS),
            max_table_elements: 1000,
            max_instances: 1,
        }
    }
}

impl ResourceLimits {
    /// Validates resource limits according to DOL constraints
    pub fn validate(&self) -> Result<(), SandboxError> {
        if self.memory_bytes > MAX_SANDBOX_MEMORY {
            return Err(SandboxError::InvalidModule(format!(
                "Memory limit {} exceeds maximum {}",
                self.memory_bytes, MAX_SANDBOX_MEMORY
            )));
        }

        if self.cpu_quota < 0.0 || self.cpu_quota > 1.0 {
            return Err(SandboxError::InvalidModule(
                "CPU quota must be between 0.0 and 1.0".to_string(),
            ));
        }

        if self.max_fuel == 0 {
            return Err(SandboxError::InvalidModule(
                "max_fuel must be greater than 0".to_string(),
            ));
        }

        Ok(())
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// CAPABILITY TYPES
// ═══════════════════════════════════════════════════════════════════════════

/// CapabilityType defines the categories of privileged operations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CapabilityType {
    // Network capabilities
    NetworkListen,
    NetworkConnect,
    NetworkBroadcast,

    // Storage capabilities
    StorageRead,
    StorageWrite,
    StorageDelete,

    // Compute capabilities
    SpawnSandbox,
    CrossSandboxCall,

    // Sensor capabilities (read external state)
    SensorTime,
    SensorRandom,
    SensorEnvironment,

    // Actuator capabilities (affect external state)
    ActuatorLog,
    ActuatorNotify,
    ActuatorCredit,

    // Special capabilities
    Unrestricted, // Only for system Spirits
}

/// CapabilityScope defines the boundaries of a capability grant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CapabilityScope {
    Global,
    Sandboxed,
    Peer,
    Domain,
}

/// A CapabilityGrant is a cryptographically signed permission.
///
/// Grants are:
/// - Explicit: No implicit permissions
/// - Signed: Verifiable authenticity
/// - Scoped: Limited to specific operations/targets
/// - Temporal: Can expire
/// - Revocable: Can be withdrawn
#[derive(Debug, Clone)]
pub struct CapabilityGrant {
    pub id: u64,
    pub capability: CapabilityType,
    pub scope: CapabilityScope,
    pub granter: [u8; 32], // Ed25519 public key
    pub grantee: [u8; 32], // Ed25519 public key
    pub granted_at: u64,   // Unix timestamp
    pub expires_at: Option<u64>,
    pub revoked: bool,
    pub signature: [u8; 64], // Ed25519 signature
}

impl CapabilityGrant {
    /// The same grant as a [`crate::capability::CapabilityGrant`], the type
    /// the host functions check.
    fn to_host_grant(&self) -> crate::capability::CapabilityGrant {
        use crate::capability::{CapabilityScope as S, CapabilityType as T};
        let capability = match self.capability {
            CapabilityType::NetworkListen => T::NetworkListen,
            CapabilityType::NetworkConnect => T::NetworkConnect,
            CapabilityType::NetworkBroadcast => T::NetworkBroadcast,
            CapabilityType::StorageRead => T::StorageRead,
            CapabilityType::StorageWrite => T::StorageWrite,
            CapabilityType::StorageDelete => T::StorageDelete,
            CapabilityType::SpawnSandbox => T::SpawnSandbox,
            CapabilityType::CrossSandboxCall => T::CrossSandboxCall,
            CapabilityType::SensorTime => T::SensorTime,
            CapabilityType::SensorRandom => T::SensorRandom,
            CapabilityType::SensorEnvironment => T::SensorEnvironment,
            CapabilityType::ActuatorLog => T::ActuatorLog,
            CapabilityType::ActuatorNotify => T::ActuatorNotify,
            CapabilityType::ActuatorCredit => T::ActuatorCredit,
            CapabilityType::Unrestricted => T::Unrestricted,
        };
        let scope = match self.scope {
            CapabilityScope::Global => S::Global,
            CapabilityScope::Sandboxed => S::Sandboxed,
            CapabilityScope::Peer => S::Peer,
            CapabilityScope::Domain => S::Domain,
        };
        crate::capability::CapabilityGrant {
            id: self.id,
            capability,
            scope,
            granter: self.granter,
            grantee: self.grantee,
            granted_at: self.granted_at,
            expires_at: self.expires_at,
            revoked: self.revoked,
            signature: self.signature,
        }
    }

    /// Checks if this grant is currently valid
    pub fn is_valid(&self) -> bool {
        if self.revoked {
            return false;
        }

        if let Some(expiry) = self.expires_at {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs();
            if now >= expiry {
                return false;
            }
        }

        true
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// EXECUTION RESULT
// ═══════════════════════════════════════════════════════════════════════════

/// Result of a sandbox execution
#[derive(Debug, Clone)]
pub struct ExecutionResult {
    pub success: bool,
    pub return_value: Option<Vec<Val>>,
    pub fuel_consumed: u64,
    pub duration: Duration,
    pub memory_used: u64,
    pub error: Option<String>,
}

// ═══════════════════════════════════════════════════════════════════════════
// SANDBOX METRICS
// ═══════════════════════════════════════════════════════════════════════════

/// Aggregate metrics for sandbox performance analysis.
/// Updated after each execution cycle.
/// Used for billing, optimization, and debugging.
#[derive(Debug, Clone)]
pub struct SandboxMetrics {
    pub sandbox_id: u64,
    pub execution_count: u64,
    pub total_fuel_consumed: u64,
    pub total_duration: Duration,
    pub peak_memory: u64,
    pub trap_count: u64,
    pub last_updated: u64, // Unix timestamp
}

impl SandboxMetrics {
    fn new(sandbox_id: u64) -> Self {
        Self {
            sandbox_id,
            execution_count: 0,
            total_fuel_consumed: 0,
            total_duration: Duration::from_secs(0),
            peak_memory: 0,
            trap_count: 0,
            last_updated: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs(),
        }
    }

    fn update(&mut self, result: &ExecutionResult) {
        self.execution_count += 1;
        self.total_fuel_consumed += result.fuel_consumed;
        self.total_duration += result.duration;
        self.peak_memory = self.peak_memory.max(result.memory_used);
        if !result.success {
            self.trap_count += 1;
        }
        self.last_updated = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// NOTE: SandboxContext has been replaced by HostState from the linker module.
// HostState provides all context needed for host function execution including
// storage, credit, network backends, and capability checking.
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
// SANDBOX
// ═══════════════════════════════════════════════════════════════════════════

/// A Sandbox is an isolated WASM execution environment for Spirits.
///
/// Each Sandbox:
/// - Has a unique identity tied to an Ed25519 owner
/// - Contains compiled WASM bytecode
/// - Operates within explicit resource limits
/// - Requires capability grants for any external operations
/// - Tracks its own resource consumption
///
/// The Sandbox implements VUDO's security model:
/// "Nothing escapes the sandbox without explicit capability."
///
/// Lifecycle:
/// 1. Initializing → Loading WASM, validating
/// 2. Ready → Module validated, awaiting execution
/// 3. Running → Currently executing
/// 4. Paused → Fuel exhausted, awaiting refuel
/// 5. Terminated → Clean shutdown
/// 6. Failed → Unrecoverable error
pub struct Sandbox {
    pub id: u64,
    pub owner: [u8; 32], // Ed25519 public key
    pub wasm_module: Vec<u8>,
    pub limits: ResourceLimits,
    pub capabilities: Vec<CapabilityGrant>,
    pub state: SandboxState,
    pub created_at: u64, // Unix timestamp
    pub last_executed: Option<u64>,
    pub fuel_consumed: u64,
    pub memory_peak: u64,

    // Wasmtime runtime components
    engine: Engine,
    module: Option<Module>,
    store: Store<HostState>,
    linker: Linker<HostState>,
    instance: Option<Instance>,

    // Metrics tracking
    metrics: SandboxMetrics,
}

/// Size of a WebAssembly linear-memory page.
const WASM_PAGE_SIZE: u64 = 65_536;

impl Sandbox {
    /// Creates a new sandbox with the given WASM module, owner, resource limits,
    /// and backend implementations.
    ///
    /// This performs initial validation:
    /// - Module size check (max 100 MB)
    /// - Owner key length check (32 bytes for Ed25519)
    /// - Resource limits validation
    ///
    /// The sandbox starts in Initializing state.
    ///
    /// # Arguments
    /// * `wasm` - The WASM bytecode to execute
    /// * `owner` - Ed25519 public key of the sandbox owner
    /// * `limits` - Resource limits for execution
    /// * `storage` - Storage backend for persistent data operations
    /// * `credit` - Credit backend for resource accounting
    /// * `network` - Network backend for communication operations
    /// * `capability_set` - Capability set defining allowed operations
    pub fn new(
        wasm: &[u8],
        owner: [u8; 32],
        limits: ResourceLimits,
        storage: Arc<dyn StorageBackend>,
        credit: Arc<dyn CreditBackend>,
        network: Arc<dyn NetworkBackend>,
        capability_set: CapabilitySet,
    ) -> Result<Self, SandboxError> {
        // Validate module size
        if wasm.is_empty() {
            return Err(SandboxError::InvalidModule(
                "WASM module is empty".to_string(),
            ));
        }

        if wasm.len() > MAX_MODULE_SIZE {
            return Err(SandboxError::InvalidModule(format!(
                "WASM module size {} exceeds maximum {}",
                wasm.len(),
                MAX_MODULE_SIZE
            )));
        }

        // Validate resource limits
        limits.validate()?;

        // Configure Wasmtime engine with resource limits
        let mut config = Config::new();
        config.consume_fuel(true);

        // Deterministic execution, so a replay reaches the same bits on any
        // host (roadmap V9):
        // - every NaN a float op produces is the canonical quiet NaN, not a
        //   CPU-dependent payload or sign;
        // - relaxed SIMD (whose results may differ by CPU) is refused at
        //   load; no Spirit uses it. Should it be enabled later, its
        //   deterministic lowering is already selected;
        // - linear memory is initialized by copying the data segments, never
        //   by copy-on-write mapping of the module image.
        config.cranelift_nan_canonicalization(true);
        config.wasm_relaxed_simd(false);
        config.relaxed_simd_deterministic(true);
        config.memory_init_cow(false);

        // Set memory limits
        config.max_wasm_stack(2 * 1024 * 1024); // 2 MB stack

        // Create engine
        let engine = Engine::new(&config)
            .map_err(|e| SandboxError::RuntimeError(format!("Failed to create engine: {}", e)))?;

        // Create linker with host function bindings
        let linker = create_linker(&engine);

        // Create HostState with all backends and capabilities
        // The owner's public key is used as the account for credit operations
        let mut host_state = HostState::new(
            storage,
            credit,
            network,
            capability_set,
            limits.max_duration,
            owner,
        );
        host_state.set_memory_limit(limits.memory_bytes);

        // Create store with HostState; enforce memory_bytes on linear memory
        let mut store = Store::new(&engine, host_state);
        store.limiter(|state| state.store_limits());

        // Set initial fuel
        store
            .set_fuel(limits.max_fuel)
            .map_err(|e| SandboxError::RuntimeError(format!("Failed to set fuel: {}", e)))?;

        let sandbox_id = Self::generate_id();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();

        Ok(Self {
            id: sandbox_id,
            owner,
            wasm_module: wasm.to_vec(),
            limits,
            capabilities: Vec::new(),
            state: SandboxState::Initializing,
            created_at: now,
            last_executed: None,
            fuel_consumed: 0,
            memory_peak: 0,
            engine,
            module: None,
            store,
            linker,
            instance: None,
            metrics: SandboxMetrics::new(sandbox_id),
        })
    }

    /// Creates a new sandbox with default in-memory backends.
    ///
    /// This is a convenience method that creates a sandbox with:
    /// - InMemoryStorage for storage operations
    /// - InMemoryCreditLedger for credit operations
    /// - MockNetworkBackend for network operations
    /// - Empty CapabilitySet (no capabilities granted)
    ///
    /// Useful for testing and simple use cases where the full backend
    /// configuration is not needed.
    pub fn new_with_defaults(
        wasm: &[u8],
        owner: [u8; 32],
        limits: ResourceLimits,
    ) -> Result<Self, SandboxError> {
        use crate::host::{InMemoryCreditLedger, InMemoryStorage, MockNetworkBackend};

        let storage = Arc::new(InMemoryStorage::new());
        let credit = Arc::new(InMemoryCreditLedger::new());
        let network = Arc::new(MockNetworkBackend::new());
        let capability_set = CapabilitySet::new();

        Self::new(
            wasm,
            owner,
            limits,
            storage,
            credit,
            network,
            capability_set,
        )
    }

    /// Initialize the sandbox by compiling the WASM module.
    ///
    /// This transitions from Initializing -> Ready or Failed.
    pub fn initialize(&mut self) -> Result<(), SandboxError> {
        if self.state != SandboxState::Initializing {
            return Err(SandboxError::RuntimeError(
                "Can only initialize from Initializing state".to_string(),
            ));
        }

        // Compile the WASM module
        let module = Module::new(&self.engine, &self.wasm_module).map_err(|e| {
            self.state = SandboxState::Failed;
            SandboxError::InvalidModule(format!("Failed to compile module: {}", e))
        })?;

        // Reject modules whose initial linear memory already exceeds the limit,
        // with a clear error instead of an opaque instantiation failure.
        // wasmtime reports this in Wasm pages (64 KiB), not bytes.
        if let Some(pages) = module.resources_required().max_initial_memory_size {
            let initial = pages.saturating_mul(WASM_PAGE_SIZE);
            if initial > self.limits.memory_bytes {
                self.state = SandboxState::Failed;
                return Err(SandboxError::InvalidModule(format!(
                    "initial memory {} bytes exceeds sandbox memory limit {} bytes",
                    initial, self.limits.memory_bytes
                )));
            }
        }

        self.module = Some(module);
        self.state = SandboxState::Ready;

        Ok(())
    }

    /// Invoke a function in the WASM module.
    ///
    /// This executes the function with the given arguments and returns the result.
    /// The sandbox must be in Ready or Paused state.
    ///
    /// During execution:
    /// - Fuel consumption is tracked
    /// - Execution time is measured
    /// - Memory usage is monitored
    /// - Timeouts are enforced
    pub fn invoke(
        &mut self,
        function: &str,
        args: &[Val],
    ) -> Result<ExecutionResult, SandboxError> {
        // Check state
        if self.state != SandboxState::Ready && self.state != SandboxState::Paused {
            return Err(SandboxError::RuntimeError(format!(
                "Cannot invoke from state {:?}",
                self.state
            )));
        }

        let instance = self.instantiate()?;

        // Get the function
        let func = instance
            .get_func(&mut self.store, function)
            .ok_or_else(|| SandboxError::FunctionNotFound(function.to_string()))?;

        // Set up execution context
        self.state = SandboxState::Running;
        self.store.data_mut().start_execution();

        let fuel_before = self.store.get_fuel().unwrap_or(0);
        let start = Instant::now();

        // Execute the function
        let mut results = vec![Val::I32(0); func.ty(&self.store).results().len()];
        let execution_result = func.call(&mut self.store, args, &mut results);

        let duration = start.elapsed();
        let fuel_after = self.store.get_fuel().unwrap_or(0);
        let fuel_consumed = fuel_before.saturating_sub(fuel_after);

        // Update tracking
        self.fuel_consumed += fuel_consumed;
        self.last_executed = Some(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs(),
        );

        // Get memory usage (approximate)
        let memory_used = self.estimate_memory_usage();
        self.memory_peak = self.memory_peak.max(memory_used);

        // Build result
        let exec_result = match execution_result {
            Ok(_) => {
                self.state = SandboxState::Ready;
                ExecutionResult {
                    success: true,
                    return_value: Some(results),
                    fuel_consumed,
                    duration,
                    memory_used,
                    error: None,
                }
            }
            Err(e) => {
                // Check if it's a timeout or trap
                if duration >= self.limits.max_duration {
                    self.state = SandboxState::Failed;
                    ExecutionResult {
                        success: false,
                        return_value: None,
                        fuel_consumed,
                        duration,
                        memory_used,
                        error: Some(format!("Timeout: {}", e)),
                    }
                } else if fuel_after == 0 {
                    self.state = SandboxState::Paused;
                    ExecutionResult {
                        success: false,
                        return_value: None,
                        fuel_consumed,
                        duration,
                        memory_used,
                        error: Some("Out of fuel".to_string()),
                    }
                } else {
                    self.state = SandboxState::Failed;
                    ExecutionResult {
                        success: false,
                        return_value: None,
                        fuel_consumed,
                        duration,
                        memory_used,
                        error: Some(format!("WASM trap: {}", e)),
                    }
                }
            }
        };

        // Update metrics
        self.metrics.update(&exec_result);

        Ok(exec_result)
    }

    /// Instantiates the module (resolving host imports) if that has not
    /// happened yet, and returns the instance. [`Sandbox::invoke`] calls
    /// this; a driver calls it to fail on link errors before the first
    /// export call.
    pub fn instantiate(&mut self) -> Result<Instance, SandboxError> {
        if let Some(instance) = self.instance {
            return Ok(instance);
        }
        let module = self
            .module
            .as_ref()
            .ok_or_else(|| SandboxError::RuntimeError("Module not initialized".to_string()))?;

        // Use linker to instantiate the module - this resolves host function imports
        let instance = self
            .linker
            .instantiate(&mut self.store, module)
            .map_err(|e| {
                self.state = SandboxState::Failed;
                SandboxError::RuntimeError(format!("Failed to instantiate module: {}", e))
            })?;

        // V3: the guest's rule checks, by the export names DOL gives them.
        let rules = module
            .exports()
            .map(|e| e.name())
            .filter(|n| n.starts_with(crate::world::RULE_EXPORT_PREFIX))
            .map(str::to_owned)
            .collect();
        self.store.data_mut().world.set_rules(rules);

        self.instance = Some(instance);
        Ok(instance)
    }

    /// The compiled module, after [`Sandbox::initialize`].
    pub fn module(&self) -> Option<&Module> {
        self.module.as_ref()
    }

    /// Copies `len` bytes of the guest's exported `memory` from `ptr`.
    pub fn read_memory(&mut self, ptr: usize, len: usize) -> Result<Vec<u8>, SandboxError> {
        let memory = self.exported_memory()?;
        let data = memory.data(&self.store);
        ptr.checked_add(len)
            .and_then(|end| data.get(ptr..end))
            .map(<[u8]>::to_vec)
            .ok_or_else(|| {
                SandboxError::RuntimeError(format!("guest memory range {ptr}+{len} out of bounds"))
            })
    }

    /// Copies `bytes` into the guest's exported `memory` at `ptr`.
    pub fn write_memory(&mut self, ptr: usize, bytes: &[u8]) -> Result<(), SandboxError> {
        let memory = self.exported_memory()?;
        memory.write(&mut self.store, ptr, bytes).map_err(|_| {
            SandboxError::RuntimeError(format!(
                "guest memory range {ptr}+{} out of bounds",
                bytes.len()
            ))
        })
    }

    fn exported_memory(&mut self) -> Result<Memory, SandboxError> {
        let instance = self.instantiate()?;
        instance
            .get_memory(&mut self.store, "memory")
            .ok_or_else(|| SandboxError::RuntimeError("guest exports no memory".to_string()))
    }

    /// The fuel left in the store, if metering is on.
    pub fn remaining_fuel(&self) -> Option<u64> {
        self.store.get_fuel().ok()
    }

    /// Sets the remaining fuel to exactly `fuel` (per-call metering).
    pub fn set_fuel(&mut self, fuel: u64) -> Result<(), SandboxError> {
        self.store
            .set_fuel(fuel)
            .map_err(|e| SandboxError::RuntimeError(format!("Failed to set fuel: {}", e)))?;
        if self.state == SandboxState::Paused && fuel > 0 {
            self.state = SandboxState::Ready;
        }
        Ok(())
    }

    /// Get the current state of the sandbox.
    pub fn get_state(&self) -> SandboxState {
        self.state
    }

    /// Get current metrics for the sandbox.
    pub fn metrics(&self) -> SandboxMetrics {
        self.metrics.clone()
    }

    /// Add a capability grant to the sandbox. The grant is also added to
    /// the `CapabilitySet` that host functions check, so it takes effect
    /// from the next guest call.
    pub fn grant_capability(&mut self, grant: CapabilityGrant) {
        self.store
            .data_mut()
            .capabilities
            .add_grant(grant.to_host_grant());
        self.capabilities.push(grant);
    }

    /// Check if the sandbox has a specific capability.
    pub fn has_capability(&self, cap_type: CapabilityType) -> bool {
        self.capabilities
            .iter()
            .any(|grant| grant.capability == cap_type && grant.is_valid())
    }

    /// The `vudo_world_v1` host state ([`HostState::world`]): submitted
    /// RenderPackets, pointer lock, live GPU resources, and so on.
    pub fn world(&self) -> &WorldHost {
        &self.store.data().world
    }

    /// Mutable `vudo_world_v1` host state, for a world driver to push input,
    /// insert assets, or install a configured host
    /// (`*sandbox.world_mut() = WorldHost::new(config)`) before
    /// [`Sandbox::initialize`].
    pub fn world_mut(&mut self) -> &mut WorldHost {
        &mut self.store.data_mut().world
    }

    /// Refuel the sandbox (add more fuel).
    pub fn refuel(&mut self, additional_fuel: u64) -> Result<(), SandboxError> {
        let current = self.store.get_fuel().unwrap_or(0);
        let new_fuel = current.saturating_add(additional_fuel);

        self.store
            .set_fuel(new_fuel)
            .map_err(|e| SandboxError::RuntimeError(format!("Failed to refuel: {}", e)))?;

        if self.state == SandboxState::Paused {
            self.state = SandboxState::Ready;
        }

        Ok(())
    }

    /// Terminate the sandbox cleanly.
    pub fn terminate(&mut self) {
        self.state = SandboxState::Terminated;
        self.instance = None;
    }

    // Helper methods

    fn generate_id() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos() as u64
    }

    fn estimate_memory_usage(&self) -> u64 {
        // This is a simple estimate based on module size
        // In a real implementation, we would query actual memory usage from wasmtime
        self.wasm_module.len() as u64
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// TESTS
// ═══════════════════════════════════════════════════════════════════════════

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_world_accessor_configures_and_exposes_host_state() {
        use crate::capability::{
            CapabilityGrant as Grant, CapabilityScope as Scope, CapabilityType as Type,
        };
        use crate::host::{InMemoryCreditLedger, InMemoryStorage, MockNetworkBackend};
        use crate::world::{Surface, WorldConfig, WorldHost};

        // Reads SurfaceInfo.width_px (offset 8) after `host_surface_info`.
        let wasm = wat::parse_str(
            r#"
            (module
              (import "vudo_world_v1" "host_surface_info" (func $si (param i32 i32) (result i32)))
              (memory (export "memory") 1)
              (data (i32.const 0) "\01\00\00\00\18\00\00\00")
              (func (export "main") (result i32)
                (if (i32.ne (call $si (i32.const 0) (i32.const 24)) (i32.const 0))
                  (then (return (i32.const -1))))
                (i32.load (i32.const 8))))
            "#,
        )
        .unwrap();

        let owner = [3u8; 32];
        let mut caps = CapabilitySet::new();
        caps.add_grant(Grant::new(
            1,
            Type::WorldRender,
            Scope::Global,
            owner,
            owner,
            0,
            None,
            [0u8; 64],
        ));
        let mut sandbox = Sandbox::new(
            &wasm,
            owner,
            ResourceLimits::default(),
            Arc::new(InMemoryStorage::new()),
            Arc::new(InMemoryCreditLedger::new()),
            Arc::new(MockNetworkBackend::new()),
            caps,
        )
        .unwrap();

        let world = WorldHost::new(WorldConfig {
            surface: Surface {
                width_px: 321,
                height_px: 123,
                scale_milli: 1000,
                refresh_mhz: 0,
            },
            ..WorldConfig::default()
        });
        let id = world.instance_id();
        *sandbox.world_mut() = world;
        assert_eq!(sandbox.world().instance_id(), id);

        sandbox.initialize().unwrap();
        let result = sandbox.invoke("main", &[]).unwrap();
        assert!(result.success, "{:?}", result.error);
        match result.return_value.as_deref() {
            Some([Val::I32(w)]) => assert_eq!(*w, 321),
            other => panic!("unexpected return {:?}", other),
        }
        assert!(sandbox.world().submitted_packets().is_empty());
    }

    #[test]
    fn test_sandbox_state_transitions() {
        // Create a minimal WASM module (empty module for testing)
        let wasm = wat::parse_str(
            r#"
            (module
                (func (export "test") (result i32)
                    i32.const 42
                )
            )
        "#,
        )
        .unwrap();

        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        assert_eq!(sandbox.get_state(), SandboxState::Initializing);

        sandbox.initialize().unwrap();
        assert_eq!(sandbox.get_state(), SandboxState::Ready);
    }

    #[test]
    fn test_sandbox_execution() {
        let wasm = wat::parse_str(
            r#"
            (module
                (func (export "add") (param i32 i32) (result i32)
                    local.get 0
                    local.get 1
                    i32.add
                )
            )
        "#,
        )
        .unwrap();

        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        sandbox.initialize().unwrap();

        let args = vec![Val::I32(10), Val::I32(32)];
        let result = sandbox.invoke("add", &args).unwrap();

        assert!(result.success);
        assert_eq!(result.return_value.as_ref().unwrap()[0].unwrap_i32(), 42);
    }

    #[test]
    fn test_resource_limits_validation() {
        let limits = ResourceLimits {
            memory_bytes: MAX_SANDBOX_MEMORY + 1,
            ..Default::default()
        };

        assert!(limits.validate().is_err());

        let limits = ResourceLimits {
            cpu_quota: 1.5,
            ..Default::default()
        };

        assert!(limits.validate().is_err());
    }

    #[test]
    fn test_capability_grant_validation() {
        let grant = CapabilityGrant {
            id: 1,
            capability: CapabilityType::ActuatorLog,
            scope: CapabilityScope::Sandboxed,
            granter: [0u8; 32],
            grantee: [1u8; 32],
            granted_at: 1000,
            expires_at: Some(2000),
            revoked: false,
            signature: [0u8; 64],
        };

        // Test revoked grant
        let mut revoked_grant = grant.clone();
        revoked_grant.revoked = true;
        assert!(!revoked_grant.is_valid());
    }

    #[test]
    fn test_sandbox_with_explicit_backends() {
        use crate::host::{InMemoryCreditLedger, InMemoryStorage, MockNetworkBackend};

        let wasm = wat::parse_str(
            r#"
            (module
                (func (export "answer") (result i32)
                    i32.const 42
                )
            )
        "#,
        )
        .unwrap();

        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        // Create explicit backends
        let storage = Arc::new(InMemoryStorage::new());
        let credit = Arc::new(InMemoryCreditLedger::new());
        let network = Arc::new(MockNetworkBackend::new());
        let capability_set = CapabilitySet::new();

        // Create sandbox with explicit backends
        let mut sandbox = Sandbox::new(
            &wasm,
            owner,
            limits,
            storage.clone(),
            credit.clone(),
            network.clone(),
            capability_set,
        )
        .unwrap();

        assert_eq!(sandbox.get_state(), SandboxState::Initializing);

        sandbox.initialize().unwrap();
        assert_eq!(sandbox.get_state(), SandboxState::Ready);

        let result = sandbox.invoke("answer", &[]).unwrap();
        assert!(result.success);
        assert_eq!(result.return_value.as_ref().unwrap()[0].unwrap_i32(), 42);
    }

    #[test]
    fn test_sandbox_linker_instantiation() {
        // Test that the linker properly instantiates modules
        let wasm = wat::parse_str(
            r#"
            (module
                (memory (export "memory") 1)
                (func (export "store_and_load") (param i32) (result i32)
                    (i32.store (i32.const 0) (local.get 0))
                    (i32.load (i32.const 0))
                )
            )
        "#,
        )
        .unwrap();

        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        sandbox.initialize().unwrap();

        // Test that memory operations work correctly
        let result = sandbox
            .invoke("store_and_load", &[Val::I32(12345)])
            .unwrap();
        assert!(result.success);
        assert_eq!(result.return_value.as_ref().unwrap()[0].unwrap_i32(), 12345);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // HELPER FUNCTIONS FOR COMPREHENSIVE TESTS
    // ═══════════════════════════════════════════════════════════════════════════

    fn create_loop_wasm() -> Vec<u8> {
        wat::parse_str(
            r#"
            (module
                (func (export "loop") (param i32) (result i32)
                    (local $i i32)
                    (local $sum i32)
                    (local.set $sum (i32.const 0))
                    (local.set $i (i32.const 0))
                    (block $break
                        (loop $continue
                            (br_if $break (i32.ge_s (local.get $i) (local.get 0)))
                            (local.set $sum (i32.add (local.get $sum) (local.get $i)))
                            (local.set $i (i32.add (local.get $i) (i32.const 1)))
                            (br $continue)
                        )
                    )
                    (local.get $sum)
                )
            )
        "#,
        )
        .unwrap()
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // EMPTY AND OVERSIZED MODULE TESTS
    // ═══════════════════════════════════════════════════════════════════════════

    #[test]
    fn test_sandbox_empty_wasm_error() {
        let wasm: Vec<u8> = vec![];
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let result = Sandbox::new_with_defaults(&wasm, owner, limits);
        assert!(result.is_err());

        match result {
            Err(SandboxError::InvalidModule(msg)) => {
                assert!(msg.contains("empty"));
            }
            _ => panic!("Expected InvalidModule error"),
        }
    }

    #[test]
    fn test_sandbox_oversized_wasm_error() {
        // Create a WASM module larger than MAX_MODULE_SIZE (100 MB)
        let wasm = vec![0u8; MAX_MODULE_SIZE + 1];
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let result = Sandbox::new_with_defaults(&wasm, owner, limits);
        assert!(result.is_err());

        match result {
            Err(SandboxError::InvalidModule(msg)) => {
                assert!(msg.contains("exceeds maximum"));
            }
            _ => panic!("Expected InvalidModule error"),
        }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // UNIQUE ID TEST
    // ═══════════════════════════════════════════════════════════════════════════

    #[test]
    fn test_sandbox_unique_ids() {
        let wasm =
            wat::parse_str(r#"(module (func (export "test") (result i32) i32.const 1))"#).unwrap();
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let sandbox1 = Sandbox::new_with_defaults(&wasm, owner, limits.clone()).unwrap();
        std::thread::sleep(std::time::Duration::from_nanos(1));
        let sandbox2 = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();

        assert_ne!(sandbox1.id, sandbox2.id);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // MULTIPLE EXECUTION AND METRICS TESTS
    // ═══════════════════════════════════════════════════════════════════════════

    #[test]
    fn test_sandbox_multiple_executions() {
        let wasm = wat::parse_str(
            r#"
            (module
                (func (export "add") (param i32 i32) (result i32)
                    local.get 0
                    local.get 1
                    i32.add
                )
            )
        "#,
        )
        .unwrap();
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        sandbox.initialize().unwrap();

        // Execute multiple times
        for i in 0..5 {
            let args = vec![Val::I32(i), Val::I32(i)];
            let result = sandbox.invoke("add", &args).unwrap();
            assert!(result.success);
            assert_eq!(result.return_value.as_ref().unwrap()[0].unwrap_i32(), i * 2);
        }

        // Check metrics
        let metrics = sandbox.metrics();
        assert_eq!(metrics.execution_count, 5);
        assert!(metrics.total_fuel_consumed > 0);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // FUNCTION NOT FOUND TEST
    // ═══════════════════════════════════════════════════════════════════════════

    #[test]
    fn test_sandbox_function_not_found() {
        let wasm =
            wat::parse_str(r#"(module (func (export "test") (result i32) i32.const 42))"#).unwrap();
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        sandbox.initialize().unwrap();

        let result = sandbox.invoke("nonexistent", &[]);
        assert!(result.is_err());

        match result.unwrap_err() {
            SandboxError::FunctionNotFound(name) => {
                assert_eq!(name, "nonexistent");
            }
            _ => panic!("Expected FunctionNotFound error"),
        }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // INVALID STATE TRANSITION TESTS
    // ═══════════════════════════════════════════════════════════════════════════

    #[test]
    fn test_sandbox_invoke_from_initializing_state() {
        let wasm =
            wat::parse_str(r#"(module (func (export "test") (result i32) i32.const 42))"#).unwrap();
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        // Don't call initialize()

        let result = sandbox.invoke("test", &[]);
        assert!(result.is_err());

        match result.unwrap_err() {
            SandboxError::RuntimeError(msg) => {
                assert!(msg.contains("Cannot invoke from state"));
            }
            _ => panic!("Expected RuntimeError"),
        }
    }

    #[test]
    fn test_sandbox_invoke_from_terminated_state() {
        let wasm =
            wat::parse_str(r#"(module (func (export "test") (result i32) i32.const 42))"#).unwrap();
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        sandbox.initialize().unwrap();
        sandbox.terminate();

        let result = sandbox.invoke("test", &[]);
        assert!(result.is_err());

        match result.unwrap_err() {
            SandboxError::RuntimeError(msg) => {
                assert!(msg.contains("Cannot invoke from state"));
            }
            _ => panic!("Expected RuntimeError"),
        }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // FUEL TESTS
    // ═══════════════════════════════════════════════════════════════════════════

    #[test]
    fn test_sandbox_fuel_consumption() {
        let wasm = create_loop_wasm();
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        sandbox.initialize().unwrap();

        // Run a loop that consumes fuel
        let result = sandbox.invoke("loop", &[Val::I32(100)]).unwrap();

        assert!(result.success);
        assert!(result.fuel_consumed > 0);
        assert!(sandbox.fuel_consumed > 0);
    }

    #[test]
    fn test_sandbox_fuel_exhaustion() {
        let wasm = create_loop_wasm();
        let owner = [0u8; 32];
        let limits = ResourceLimits {
            max_fuel: 100, // Very low fuel
            ..Default::default()
        };

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        sandbox.initialize().unwrap();

        // Run a loop that will exhaust fuel
        let result = sandbox.invoke("loop", &[Val::I32(1000000)]).unwrap();

        assert!(!result.success);
        assert!(result.error.is_some());
        assert_eq!(sandbox.get_state(), SandboxState::Paused);
    }

    #[test]
    fn test_sandbox_refuel() {
        let wasm = create_loop_wasm();
        let owner = [0u8; 32];
        let limits = ResourceLimits {
            max_fuel: 100, // Very low fuel
            ..Default::default()
        };

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        sandbox.initialize().unwrap();

        // Exhaust fuel
        let _ = sandbox.invoke("loop", &[Val::I32(1000000)]);
        assert_eq!(sandbox.get_state(), SandboxState::Paused);

        // Refuel
        sandbox.refuel(1_000_000).unwrap();
        assert_eq!(sandbox.get_state(), SandboxState::Ready);

        // Should be able to execute again
        let result = sandbox.invoke("loop", &[Val::I32(10)]).unwrap();
        assert!(result.success);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // ADDITIONAL RESOURCE LIMITS TESTS
    // ═══════════════════════════════════════════════════════════════════════════

    #[test]
    fn test_resource_limits_negative_cpu_quota() {
        let limits = ResourceLimits {
            cpu_quota: -0.5,
            ..Default::default()
        };

        let result = limits.validate();
        assert!(result.is_err());
    }

    #[test]
    fn test_resource_limits_zero_max_fuel() {
        let limits = ResourceLimits {
            max_fuel: 0,
            ..Default::default()
        };

        let result = limits.validate();
        assert!(result.is_err());

        match result.unwrap_err() {
            SandboxError::InvalidModule(msg) => {
                assert!(msg.contains("max_fuel"));
            }
            _ => panic!("Expected InvalidModule error"),
        }
    }

    #[test]
    fn test_resource_limits_default_values() {
        let limits = ResourceLimits::default();

        assert_eq!(limits.memory_bytes, DEFAULT_MEMORY_BYTES);
        assert_eq!(limits.cpu_quota, DEFAULT_CPU_QUOTA);
        assert_eq!(limits.max_fuel, DEFAULT_MAX_FUEL);
        assert_eq!(
            limits.max_duration,
            Duration::from_secs(DEFAULT_MAX_DURATION_SECS)
        );
        assert!(limits.validate().is_ok());
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // CAPABILITY TESTS
    // ═══════════════════════════════════════════════════════════════════════════

    #[test]
    fn test_sandbox_grant_capability() {
        let wasm =
            wat::parse_str(r#"(module (func (export "test") (result i32) i32.const 42))"#).unwrap();
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();

        // Initially no capabilities
        assert!(!sandbox.has_capability(CapabilityType::NetworkConnect));

        // Grant a capability
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let grant = CapabilityGrant {
            id: 1,
            capability: CapabilityType::NetworkConnect,
            scope: CapabilityScope::Global,
            granter: [0u8; 32],
            grantee: owner,
            granted_at: now,
            expires_at: None,
            revoked: false,
            signature: [0u8; 64],
        };

        sandbox.grant_capability(grant);
        assert!(sandbox.has_capability(CapabilityType::NetworkConnect));
    }

    /// A grant made through `grant_capability` must reach the
    /// `CapabilitySet` that host functions check, not only the sandbox's
    /// own grant list.
    #[test]
    fn test_sandbox_grant_capability_reaches_host_functions() {
        let wasm = wat::parse_str(
            r#"(module
                (import "vudo" "host_time_now" (func $now (result i64)))
                (func (export "wall") (result i64) call $now))"#,
        )
        .unwrap();
        let owner = [0u8; 32];
        let mut sandbox =
            Sandbox::new_with_defaults(&wasm, owner, ResourceLimits::default()).unwrap();
        sandbox.initialize().unwrap();
        let wall = |sb: &mut Sandbox| match sb.invoke("wall", &[]).unwrap().return_value {
            Some(v) => v[0].unwrap_i64(),
            None => panic!("no return value"),
        };
        // SensorTime not granted: host_time_now returns -1.
        assert_eq!(wall(&mut sandbox), -1);

        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        sandbox.grant_capability(CapabilityGrant {
            id: 1,
            capability: CapabilityType::SensorTime,
            scope: CapabilityScope::Global,
            granter: [0u8; 32],
            grantee: owner,
            granted_at: now,
            expires_at: None,
            revoked: false,
            signature: [0u8; 64],
        });
        assert!(sandbox.has_capability(CapabilityType::SensorTime));
        assert!(wall(&mut sandbox) > 0, "grant did not reach the host");
    }

    #[test]
    fn test_sandbox_expired_capability() {
        let wasm =
            wat::parse_str(r#"(module (func (export "test") (result i32) i32.const 42))"#).unwrap();
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();

        // Grant an already expired capability
        let grant = CapabilityGrant {
            id: 1,
            capability: CapabilityType::NetworkConnect,
            scope: CapabilityScope::Global,
            granter: [0u8; 32],
            grantee: owner,
            granted_at: 1000,
            expires_at: Some(1001), // Already expired
            revoked: false,
            signature: [0u8; 64],
        };

        sandbox.grant_capability(grant);
        assert!(!sandbox.has_capability(CapabilityType::NetworkConnect));
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // METRICS TESTS
    // ═══════════════════════════════════════════════════════════════════════════

    #[test]
    fn test_sandbox_metrics_initial() {
        let wasm =
            wat::parse_str(r#"(module (func (export "test") (result i32) i32.const 42))"#).unwrap();
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        let metrics = sandbox.metrics();

        assert_eq!(metrics.execution_count, 0);
        assert_eq!(metrics.total_fuel_consumed, 0);
        assert_eq!(metrics.trap_count, 0);
        assert_eq!(metrics.peak_memory, 0);
    }

    #[test]
    fn test_sandbox_metrics_after_execution() {
        let wasm = wat::parse_str(
            r#"
            (module
                (func (export "add") (param i32 i32) (result i32)
                    local.get 0
                    local.get 1
                    i32.add
                )
            )
        "#,
        )
        .unwrap();
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        sandbox.initialize().unwrap();

        let args = vec![Val::I32(1), Val::I32(2)];
        sandbox.invoke("add", &args).unwrap();

        let metrics = sandbox.metrics();
        assert_eq!(metrics.execution_count, 1);
        assert!(metrics.total_fuel_consumed > 0);
        assert!(metrics.total_duration > Duration::from_secs(0));
    }

    #[test]
    fn test_sandbox_metrics_trap_count() {
        let wasm = create_loop_wasm();
        let owner = [0u8; 32];
        let limits = ResourceLimits {
            max_fuel: 50, // Very low fuel to cause failure
            ..Default::default()
        };

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        sandbox.initialize().unwrap();

        // This should fail due to fuel exhaustion
        let _ = sandbox.invoke("loop", &[Val::I32(1000000)]);

        let metrics = sandbox.metrics();
        assert_eq!(metrics.trap_count, 1);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // TERMINATION TESTS
    // ═══════════════════════════════════════════════════════════════════════════

    #[test]
    fn test_sandbox_terminate() {
        let wasm =
            wat::parse_str(r#"(module (func (export "test") (result i32) i32.const 42))"#).unwrap();
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        sandbox.initialize().unwrap();
        assert_eq!(sandbox.get_state(), SandboxState::Ready);

        sandbox.terminate();
        assert_eq!(sandbox.get_state(), SandboxState::Terminated);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // INITIALIZATION TESTS
    // ═══════════════════════════════════════════════════════════════════════════

    #[test]
    fn test_sandbox_double_initialize() {
        let wasm =
            wat::parse_str(r#"(module (func (export "test") (result i32) i32.const 42))"#).unwrap();
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        sandbox.initialize().unwrap();

        // Second initialization should fail
        let result = sandbox.initialize();
        assert!(result.is_err());
    }

    #[test]
    fn test_sandbox_invalid_wasm_module() {
        // Invalid WASM bytes (not a valid module)
        let wasm = vec![0x00, 0x01, 0x02, 0x03];
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        let result = sandbox.initialize();

        assert!(result.is_err());
        assert_eq!(sandbox.get_state(), SandboxState::Failed);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // ERROR DISPLAY TESTS
    // ═══════════════════════════════════════════════════════════════════════════

    #[test]
    fn test_sandbox_error_display() {
        let errors = vec![
            (SandboxError::OutOfMemory, "Out of memory"),
            (SandboxError::CpuQuotaExceeded, "CPU quota exceeded"),
            (
                SandboxError::CapabilityDenied("test".to_string()),
                "Capability denied: test",
            ),
            (
                SandboxError::WasmTrap("trap".to_string()),
                "WASM trap: trap",
            ),
            (SandboxError::Timeout, "Execution timeout"),
            (
                SandboxError::InvalidModule("bad".to_string()),
                "Invalid module: bad",
            ),
            (
                SandboxError::RuntimeError("err".to_string()),
                "Runtime error: err",
            ),
            (
                SandboxError::FunctionNotFound("fn".to_string()),
                "Function not found: fn",
            ),
        ];

        for (error, expected_msg) in errors {
            assert_eq!(format!("{}", error), expected_msg);
        }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // STATE TESTS
    // ═══════════════════════════════════════════════════════════════════════════

    #[test]
    fn test_sandbox_state_equality() {
        assert_eq!(SandboxState::Initializing, SandboxState::Initializing);
        assert_ne!(SandboxState::Initializing, SandboxState::Ready);
        assert_ne!(SandboxState::Running, SandboxState::Paused);
    }

    #[test]
    fn test_sandbox_state_debug() {
        let state = SandboxState::Ready;
        let debug_str = format!("{:?}", state);
        assert_eq!(debug_str, "Ready");
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // EXECUTION RESULT TESTS
    // ═══════════════════════════════════════════════════════════════════════════

    #[test]
    fn test_execution_result_success() {
        let wasm = wat::parse_str(
            r#"
            (module
                (func (export "mul") (param i32 i32) (result i32)
                    local.get 0
                    local.get 1
                    i32.mul
                )
            )
        "#,
        )
        .unwrap();
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        sandbox.initialize().unwrap();

        let result = sandbox.invoke("mul", &[Val::I32(7), Val::I32(6)]).unwrap();

        assert!(result.success);
        assert!(result.error.is_none());
        assert!(result.fuel_consumed > 0);
        assert!(result.duration > Duration::from_secs(0));
        assert_eq!(result.return_value.as_ref().unwrap()[0].unwrap_i32(), 42);
    }

    #[test]
    fn test_execution_result_with_void_function() {
        let wasm = wat::parse_str(
            r#"
            (module
                (global $count (mut i32) (i32.const 0))
                (func (export "increment")
                    global.get $count
                    i32.const 1
                    i32.add
                    global.set $count
                )
            )
        "#,
        )
        .unwrap();
        let owner = [0u8; 32];
        let limits = ResourceLimits::default();

        let mut sandbox = Sandbox::new_with_defaults(&wasm, owner, limits).unwrap();
        sandbox.initialize().unwrap();

        let result = sandbox.invoke("increment", &[]).unwrap();

        assert!(result.success);
        assert!(result.return_value.as_ref().unwrap().is_empty());
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // CONSTANTS TESTS
    // ═══════════════════════════════════════════════════════════════════════════

    #[test]
    fn test_constants() {
        assert_eq!(DEFAULT_MEMORY_BYTES, 67_108_864); // 64 MB
        assert_eq!(DEFAULT_CPU_QUOTA, 0.1); // 10%
        assert_eq!(DEFAULT_MAX_FUEL, 1_000_000_000); // 1 billion
        assert_eq!(DEFAULT_MAX_DURATION_SECS, 30); // 30 seconds
        assert_eq!(MAX_SANDBOX_MEMORY, 1_073_741_824); // 1 GB
        assert_eq!(MAX_MODULE_SIZE, 104_857_600); // 100 MB
    }
}
