fn main() {
    // The built-in extensions are compiled in (include_dir!); rebuild when they change.
    println!("cargo:rerun-if-changed=../extensions");
    tauri_build::build()
}
