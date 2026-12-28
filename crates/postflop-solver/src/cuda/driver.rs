//! Minimal CUDA Driver API boundary. No runtime compiler or CUDA link-time dependency.
//! Every handle stays on the creating thread and all kernels use one ordered stream.
use std::ffi::{c_char, c_int, c_uint, c_void, CStr, CString};
use std::ptr::{self, null_mut};

type Handle = *mut c_void;
type Code = c_int;
pub(super) type DevicePtr = u64;

#[cfg(windows)]
mod loader {
    use super::*;
    #[link(name = "kernel32")]
    extern "system" {
        fn LoadLibraryExW(path: *const u16, file: Handle, flags: u32) -> Handle;
        fn GetProcAddress(dll: Handle, name: *const c_char) -> Handle;
        fn FreeLibrary(dll: Handle) -> i32;
    }
    pub(super) fn open() -> Handle {
        let path: Vec<_> = "nvcuda.dll\0".encode_utf16().collect();
        // LOAD_LIBRARY_SEARCH_SYSTEM32. Do not search the working directory.
        unsafe { LoadLibraryExW(path.as_ptr(), null_mut(), 0x800) }
    }
    pub(super) fn symbol(dll: Handle, name: &CStr) -> Handle {
        unsafe { GetProcAddress(dll, name.as_ptr()) }
    }
    pub(super) fn close(dll: Handle) {
        unsafe {
            FreeLibrary(dll);
        }
    }
}
#[cfg(target_os = "linux")]
mod loader {
    use super::*;
    #[link(name = "dl")]
    extern "C" {
        fn dlopen(path: *const c_char, flags: c_int) -> Handle;
        fn dlsym(handle: Handle, name: *const c_char) -> Handle;
        fn dlclose(handle: Handle) -> i32;
    }
    pub(super) fn open() -> Handle {
        unsafe { dlopen(c"libcuda.so.1".as_ptr(), 2) }
    }
    pub(super) fn symbol(dll: Handle, name: &CStr) -> Handle {
        unsafe { dlsym(dll, name.as_ptr()) }
    }
    pub(super) fn close(dll: Handle) {
        unsafe {
            dlclose(dll);
        }
    }
}

struct Library(Handle);
struct Module(Handle);
// SAFETY: embedded module is immutable, has no globals, and is shared only in
// the retained primary context on device 0. It lives until process exit.
unsafe impl Send for Module {}
unsafe impl Sync for Module {}
static MODULE: std::sync::OnceLock<Result<Module, String>> = std::sync::OnceLock::new();
// SAFETY: the immutable driver function table can be called from any thread.
// Each Device (including the current context stack and stream) stays !Send.
unsafe impl Send for Library {}
unsafe impl Sync for Library {}
static DRIVER: std::sync::OnceLock<Result<Api, String>> = std::sync::OnceLock::new();
static PRIMARY: std::sync::OnceLock<Result<(), String>> = std::sync::OnceLock::new();
impl Drop for Library {
    fn drop(&mut self) {
        loader::close(self.0)
    }
}

macro_rules! driver {
    ($($name:ident:($($a:ty),*)),* $(,)?) => {
        #[allow(non_snake_case)]
        struct Api {
            $($name:unsafe extern "system" fn($($a),*)->Code,)*
            _library:Library,
        }
        impl Api {
            fn load()->Result<Self,String>{
                let raw=loader::open();
                if raw.is_null(){return Err("CUDA driver unavailable".into())}
                let lib=Library(raw);
                Ok(Self{
                    $($name:{
                        let name=CStr::from_bytes_with_nul(concat!(stringify!($name),"\0").as_bytes()).unwrap();
                        let address=loader::symbol(lib.0,name);
                        if address.is_null(){return Err(format!("Missing CUDA function {}",stringify!($name)))}
                        // SAFETY: signatures here match the CUDA 12.8 driver ABI on 64-bit hosts.
                        unsafe{std::mem::transmute::<Handle,unsafe extern "system" fn($($a),*)->Code>(address)}
                    },)*
                    _library:lib,
                })
            }
        }
    }
}
driver! {
    cuInit:(c_uint),
    cuDeviceGet:(*mut c_int,c_int),
    cuDeviceGetName:(*mut c_char,c_int,c_int),
    cuDevicePrimaryCtxRetain:(*mut Handle,c_int),
    cuDevicePrimaryCtxRelease_v2:(c_int),
    cuCtxPushCurrent_v2:(Handle),
    cuCtxPopCurrent_v2:(*mut Handle),
    cuStreamCreate:(*mut Handle,c_uint),
    cuStreamSynchronize:(Handle),
    cuStreamDestroy_v2:(Handle),
    cuModuleLoadData:(*mut Handle,*const c_void),
    cuModuleGetFunction:(*mut Handle,Handle,*const c_char),
    cuMemAlloc_v2:(*mut DevicePtr,usize),
    cuMemGetInfo_v2:(*mut usize,*mut usize),
    cuMemFree_v2:(DevicePtr),
    cuMemcpyHtoD_v2:(DevicePtr,*const c_void,usize),
    cuMemcpyDtoH_v2:(*mut c_void,DevicePtr,usize),
    cuLaunchKernel:(Handle,c_uint,c_uint,c_uint,c_uint,c_uint,c_uint,c_uint,Handle,*mut Handle,*mut Handle),
    cuGetErrorName:(Code,*mut *const c_char),
}
impl Api {
    fn check(&self, code: Code, what: &str) -> Result<(), String> {
        if code == 0 {
            return Ok(());
        }
        let mut name = ptr::null();
        if unsafe { (self.cuGetErrorName)(code, &mut name) } == 0 && !name.is_null() {
            return Err(format!(
                "{what}: {}",
                unsafe { CStr::from_ptr(name) }.to_string_lossy()
            ));
        }
        Err(format!("{what}: CUDA error {code}"))
    }
}

pub(super) struct Device {
    api: &'static Api,
    ordinal: c_int,
    context: Handle,
    current: bool,
    stream: Handle,
    module: Handle,
    buffers: Vec<DevicePtr>,
    pub bytes: usize,
    capacity: usize,
    pub name: String,
}

pub(super) struct Kernel(Handle);

impl Device {
    pub fn new(profile: crate::Profile) -> Result<Self, String> {
        let api = DRIVER
            .get_or_init(Api::load)
            .as_ref()
            .map_err(Clone::clone)?;
        let mut ordinal = 0;
        let mut name = [0i8; 128];
        // SAFETY: CUDA writes only to the destination values of the indicated size.
        unsafe {
            api.check((api.cuInit)(0), "cuInit")?;
            api.check((api.cuDeviceGet)(&mut ordinal, 0), "cuDeviceGet")?;
            api.check(
                (api.cuDeviceGetName)(name.as_mut_ptr(), 127, ordinal),
                "GPU name",
            )?;
        }
        let name = unsafe { CStr::from_ptr(name.as_ptr()) }
            .to_string_lossy()
            .into_owned();
        // One process-lifetime reference keeps the primary context warm across jobs.
        // CUDA reclaims it on exit. No user buffers or streams are cached.
        PRIMARY
            .get_or_init(|| {
                let mut handle = null_mut();
                api.check(
                    unsafe { (api.cuDevicePrimaryCtxRetain)(&mut handle, ordinal) },
                    "initialize GPU",
                )
            })
            .clone()?;
        let mut d = Self {
            api,
            ordinal,
            context: null_mut(),
            current: false,
            stream: null_mut(),
            module: null_mut(),
            buffers: vec![],
            bytes: 0,
            capacity: match profile {
                crate::Profile::HighMemory => 21 << 30,
                crate::Profile::Workstation => 10 << 30,
                crate::Profile::Standard => 768 << 20,
            },
            name,
        };
        let a = &d.api;

        unsafe {
            a.check(
                (a.cuDevicePrimaryCtxRetain)(&mut d.context, ordinal),
                "retain GPU",
            )?;
            a.check((a.cuCtxPushCurrent_v2)(d.context), "activate GPU")?;
            d.current = true;
            a.check((a.cuStreamCreate)(&mut d.stream, 0), "create stream")?;
            d.module = MODULE
                .get_or_init(|| {
                    let mut m = null_mut();
                    let source =
                        CString::new(include_bytes!("solve.ptx").as_slice()).expect("embedded PTX");
                    a.check(
                        (a.cuModuleLoadData)(&mut m, source.as_ptr().cast()),
                        "load PTX",
                    )?;
                    Ok(Module(m))
                })
                .as_ref()
                .map_err(Clone::clone)?
                .0;
            if profile == crate::Profile::HighMemory {
                let (mut available, mut total) = (0usize, 0usize);
                a.check(
                    (a.cuMemGetInfo_v2)(&mut available, &mut total),
                    "query GPU memory",
                )?;
                d.capacity = d.capacity.min(available.min(total));
            }
        }
        Ok(d)
    }
    pub fn function(&self, name: &CStr) -> Result<Kernel, String> {
        let mut k = null_mut();
        self.api.check(
            unsafe { (self.api.cuModuleGetFunction)(&mut k, self.module, name.as_ptr()) },
            "load kernel",
        )?;
        Ok(Kernel(k))
    }
    pub fn reserve(&mut self, bytes: usize) -> Result<DevicePtr, String> {
        let bytes = bytes.max(1);
        if bytes > self.capacity - self.bytes {
            return Err(format!(
                "CUDA workspace exceeds {} MiB",
                self.capacity >> 20
            ));
        }
        let mut address = 0;
        self.api.check(
            unsafe { (self.api.cuMemAlloc_v2)(&mut address, bytes) },
            "allocate GPU memory",
        )?;
        self.buffers.push(address);
        self.bytes += bytes;
        Ok(address)
    }
    pub fn send<T: Copy>(&mut self, data: &[T]) -> Result<DevicePtr, String> {
        let bytes = std::mem::size_of_val(data);
        let target = self.reserve(bytes)?;
        if bytes > 0 {
            self.api.check(
                unsafe { (self.api.cuMemcpyHtoD_v2)(target, data.as_ptr().cast(), bytes) },
                "upload data",
            )?;
        }
        Ok(target)
    }
    pub fn upload_cells(&self, target: DevicePtr, cells: &[[f64; 3]]) -> Result<(), String> {
        self.api.check(
            unsafe {
                (self.api.cuMemcpyHtoD_v2)(
                    target,
                    cells.as_ptr().cast(),
                    std::mem::size_of_val(cells),
                )
            },
            "upload strategy",
        )
    }
    pub fn cells(&self, from: DevicePtr, to: &mut [[f64; 3]]) -> Result<(), String> {
        self.wait()?;
        self.api.check(
            unsafe {
                (self.api.cuMemcpyDtoH_v2)(to.as_mut_ptr().cast(), from, std::mem::size_of_val(to))
            },
            "read strategy",
        )
    }
    /// Caller supplies pointers to the PTX-defined scalar arguments of this kernel.
    pub unsafe fn launch(
        &self,
        k: &Kernel,
        threads: u32,
        args: &mut [Handle],
    ) -> Result<(), String> {
        if threads == 0 {
            return Ok(());
        }
        self.api.check(
            (self.api.cuLaunchKernel)(
                k.0,
                threads.div_ceil(128),
                1,
                1,
                128,
                1,
                1,
                0,
                self.stream,
                args.as_mut_ptr(),
                null_mut(),
            ),
            "launch kernel",
        )
    }
    pub fn wait(&self) -> Result<(), String> {
        self.api.check(
            unsafe { (self.api.cuStreamSynchronize)(self.stream) },
            "synchronize GPU",
        )
    }
}
impl Drop for Device {
    fn drop(&mut self) {
        let a = &self.api;
        // Release partial initializations as well as successful runs and cancellations.
        unsafe {
            if !self.stream.is_null() {
                (a.cuStreamSynchronize)(self.stream);
            }
            for p in self.buffers.drain(..) {
                (a.cuMemFree_v2)(p);
            }

            if !self.stream.is_null() {
                (a.cuStreamDestroy_v2)(self.stream);
            }
            if self.current {
                let mut old = null_mut();
                (a.cuCtxPopCurrent_v2)(&mut old);
            }
            if !self.context.is_null() {
                (a.cuDevicePrimaryCtxRelease_v2)(self.ordinal);
            }
        }
    }
}
