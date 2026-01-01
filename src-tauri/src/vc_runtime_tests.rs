use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;

#[test]
fn the_binary_loads_no_visual_cpp_runtime_dll() {
    for dll in ["vcruntime140.dll", "vcruntime140_1.dll"] {
        let name: Vec<u16> = dll.encode_utf16().chain([0]).collect();
        // SAFETY: NUL-terminated and alive for the call; only looks up an already-loaded module.
        let module = unsafe { GetModuleHandleW(name.as_ptr()) };
        assert!(
            module.is_null(),
            "{dll} is loaded: the Visual C++ runtime is linked dynamically"
        );
    }
}
