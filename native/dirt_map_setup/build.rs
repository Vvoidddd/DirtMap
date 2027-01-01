fn main() {
    println!("cargo:rerun-if-changed=payload.zip");
    println!("cargo:rerun-if-changed=assets\\installer.ico");
    println!("cargo:rerun-if-changed=assets\\installer.manifest");
    println!("cargo:rerun-if-changed=installer.rc");
    println!("cargo:rerun-if-changed=installer-debug.rc");
    let resource = if std::env::var("PROFILE").as_deref() == Ok("release") {
        "installer.rc"
    } else {
        "installer-debug.rc"
    };
    embed_resource::compile(resource, embed_resource::NONE)
        .manifest_optional()
        .expect("compile Windows installer resources");
}
