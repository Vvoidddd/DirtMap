fn main() {
    println!("cargo:rerun-if-changed=capture.c");
    cc::Build::new()
        .file("capture.c")
        .compile("dirt_map_capture");
}
