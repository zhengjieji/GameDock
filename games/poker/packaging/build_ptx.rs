//! Rebuild the embedded CUDA PTX with NVRTC, on a 64-bit Linux or Windows host.
//! rustc --edition=2021 packaging/build_ptx.rs -o build_ptx
//! ./build_ptx /absolute/path/to/the/NVRTC/shared-library
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::path::Path;
use std::ptr::{null, null_mut};

type Handle = *mut c_void;

#[cfg(windows)]
mod loader {
    use super::*;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    extern "system" {
        fn LoadLibraryExW(path: *const u16, file: Handle, flags: u32) -> Handle;
        fn GetProcAddress(dll: Handle, name: *const c_char) -> Handle;
    }
    pub fn open(file: &Path) -> Handle {
        let path: Vec<u16> = file.as_os_str().encode_wide().chain(Some(0)).collect();
        // Load only from the selected CUDA installation and System32.
        unsafe { LoadLibraryExW(path.as_ptr(), null_mut(), 0x900) }
    }
    pub fn symbol(dll: Handle, name: &CStr) -> Handle {
        unsafe { GetProcAddress(dll, name.as_ptr()) }
    }
}

#[cfg(target_os = "linux")]
mod loader {
    use super::*;
    use std::os::unix::ffi::OsStrExt;

    #[link(name = "dl")]
    extern "C" {
        fn dlopen(path: *const c_char, flags: c_int) -> Handle;
        fn dlsym(dll: Handle, name: *const c_char) -> Handle;
    }
    pub fn open(path: &Path) -> Handle {
        let file = CString::new(path.as_os_str().as_bytes()).unwrap();
        unsafe { dlopen(file.as_ptr(), 2) }
    }
    pub fn symbol(dll: Handle, name: &CStr) -> Handle {
        unsafe { dlsym(dll, name.as_ptr()) }
    }
}

macro_rules! load {
    ($lib:expr,$name:expr,($($t:ty),*)) => {{
        let address=loader::symbol($lib,$name);
        assert!(!address.is_null(),"Missing symbol {:?}",$name);
        // Signatures match the NVRTC C ABI. The library remains loaded
        // throughout this one-shot compiler invocation.
        unsafe { std::mem::transmute::<Handle,unsafe extern "system" fn($($t),*)->c_int>(address) }
    }};
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let path = std::env::args_os()
        .nth(1)
        .ok_or("Expected a trusted path to NVRTC")?;
    let library = loader::open(&Path::new(&path).canonicalize()?);
    if library.is_null() {
        return Err("Cannot load NVRTC".into());
    }
    type Str = *const c_char;
    let create = load!(
        library,
        c"nvrtcCreateProgram",
        (*mut Handle, Str, Str, c_int, *const Str, *const Str)
    );
    let compile = load!(library, c"nvrtcCompileProgram", (Handle, c_int, *const Str));
    let log_size = load!(library, c"nvrtcGetProgramLogSize", (Handle, *mut usize));
    let log = load!(library, c"nvrtcGetProgramLog", (Handle, *mut c_char));
    let ptx_size = load!(library, c"nvrtcGetPTXSize", (Handle, *mut usize));
    let ptx = load!(library, c"nvrtcGetPTX", (Handle, *mut c_char));
    let destroy = load!(library, c"nvrtcDestroyProgram", (*mut Handle));
    let folder = Path::new("crates/postflop-solver/src/cuda");
    let source = CString::new(std::fs::read(folder.join("solve.cu"))?)?;
    let options = [
        c"--std=c++14",
        c"--gpu-architecture=compute_75",
        c"--fmad=false",
        c"--prec-div=true",
        c"--prec-sqrt=true",
    ]
    .map(CStr::as_ptr);
    let mut program = null_mut();
    // The source and all option strings outlive compilation. NVRTC reports
    // buffer sizes including the trailing NUL.
    unsafe {
        let code = create(
            &mut program,
            source.as_ptr(),
            c"solve.cu".as_ptr(),
            0,
            null(),
            null(),
        );
        if code != 0 {
            return Err(format!("nvrtcCreateProgram failed ({code})").into());
        }
        let status = compile(program, options.len() as c_int, options.as_ptr());
        let mut size = 0;
        if log_size(program, &mut size) == 0 && size > 1 {
            let mut data = vec![0u8; size];
            if log(program, data.as_mut_ptr().cast()) == 0 {
                eprintln!("{}", String::from_utf8_lossy(&data[..size - 1]));
            }
        }
        let compiled = status == 0 && ptx_size(program, &mut size) == 0 && size > 1;
        let mut data = vec![0u8; if compiled { size } else { 0 }];
        let ok = compiled && ptx(program, data.as_mut_ptr().cast()) == 0;
        destroy(&mut program);
        if !ok {
            return Err(format!("NVRTC compilation or PTX export failed ({status})").into());
        }
        let result = CStr::from_bytes_with_nul(&data)?
            .to_str()?
            .replace("\r\n", "\n");
        std::fs::write(folder.join("solve.ptx"), result.as_bytes())?;
        println!("PTX {} bytes", result.len());
    }
    Ok(())
}
