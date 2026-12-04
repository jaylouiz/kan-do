use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
  apple_intelligence();
  tauri_build::build()
}

/// Apple Intelligence bridge (#948, D1): compiles `swift/AppleIntelligence.swift` into a static library and links it,
/// but only on macOS and only when the active SDK has `FoundationModels.framework` (Xcode 26 or newer). Without it
/// nothing is compiled and `src/apple_intelligence.rs` builds its stub, which answers "unavailable": an older Xcode
/// (or a CI runner) still builds the app, without the feature. The framework is weak-linked, so the app still starts
/// on a macOS without it.
fn apple_intelligence() {
  println!("cargo::rustc-check-cfg=cfg(kd_foundation_models)");
  println!("cargo:rerun-if-changed=swift/AppleIntelligence.swift");
  println!("cargo:rerun-if-env-changed=KANDO_NO_APPLE_INTELLIGENCE");
  println!("cargo:rerun-if-env-changed=DEVELOPER_DIR");

  if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
    return;
  }
  if std::env::var_os("KANDO_NO_APPLE_INTELLIGENCE").is_some() {
    println!("cargo:warning=Apple Intelligence bridge skipped (KANDO_NO_APPLE_INTELLIGENCE)");
    return;
  }
  let Some(sdk) = xcrun(&["--sdk", "macosx", "--show-sdk-path"]) else {
    println!("cargo:warning=Apple Intelligence bridge skipped: no macOS SDK (xcrun)");
    return;
  };
  if !Path::new(&sdk).join("System/Library/Frameworks/FoundationModels.framework").exists() {
    println!("cargo:warning=Apple Intelligence bridge skipped: the macOS SDK has no FoundationModels (Xcode 26 or newer needed)");
    return;
  }
  let Some(swiftc) = xcrun(&["--find", "swiftc"]) else {
    println!("cargo:warning=Apple Intelligence bridge skipped: no swiftc");
    return;
  };

  let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
  let library = out_dir.join("libkando_apple_intelligence.a");
  let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
    Ok("x86_64") => "x86_64",
    _ => "arm64",
  };
  let status = Command::new(&swiftc)
    .args([
      "-emit-library",
      "-static",
      "-parse-as-library",
      "-O",
      "-module-name",
      "KandoAppleIntelligence",
      "-target",
      &format!("{arch}-apple-macos12.0"),
      "-sdk",
      &sdk,
      // Weak link, not the autolinked strong one: the app must start where the framework does not exist.
      "-Xfrontend",
      "-disable-autolink-framework",
      "-Xfrontend",
      "FoundationModels",
      "swift/AppleIntelligence.swift",
      "-o",
    ])
    .arg(&library)
    .status()
    .expect("run swiftc");
  if !status.success() {
    panic!("swiftc failed to build swift/AppleIntelligence.swift");
  }

  // The Swift runtime: the OS copy (`/usr/lib/swift`) and the toolchain's back-deployment shims.
  let toolchain_lib = Path::new(&swiftc).parent().and_then(Path::parent).map(|usr| usr.join("lib/swift/macosx"));
  println!("cargo:rustc-link-search=native={}", out_dir.display());
  println!("cargo:rustc-link-lib=static=kando_apple_intelligence");
  println!("cargo:rustc-link-search=native=/usr/lib/swift");
  if let Some(dir) = toolchain_lib {
    println!("cargo:rustc-link-search=native={}", dir.display());
  }
  println!("cargo:rustc-link-search=framework={sdk}/System/Library/Frameworks");
  println!("cargo:rustc-link-arg=-Wl,-weak_framework,FoundationModels");
  println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
  println!("cargo:rustc-cfg=kd_foundation_models");
}

fn xcrun(args: &[&str]) -> Option<String> {
  let output = Command::new("xcrun").args(args).output().ok()?;
  if !output.status.success() {
    return None;
  }
  let text = String::from_utf8(output.stdout).ok()?.trim().to_string();
  (!text.is_empty()).then_some(text)
}
