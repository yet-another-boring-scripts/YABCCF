use std::{env, fs, path::PathBuf, process::Command};

fn main() {
    embed_runner();
    tauri_build::build()
}

// The computer runner (../../runner, Go) goes inside the desktop app. Without Go the app is built without it,
// unless YABCCF_RUNNER_REQUIRED is set (release builds).
fn embed_runner() {
    println!("cargo:rerun-if-changed=../../runner");
    println!("cargo:rerun-if-env-changed=YABCCF_RUNNER_REQUIRED");
    let out = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR")).join("runner.bin");
    let goos = match env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("windows") => "windows",
        Ok("linux") => "linux",
        Ok("macos") => "darwin",
        _ => "", // phones have no runner
    };
    let goarch = match env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        _ => "amd64",
    };
    let version = format!("-s -w -X main.version=app-{}", env!("CARGO_PKG_VERSION"));
    let built = !goos.is_empty()
        && Command::new("go")
            .current_dir("../../runner")
            .env("GOOS", goos)
            .env("GOARCH", goarch)
            .env("CGO_ENABLED", "0")
            .args(["build", "-trimpath", "-ldflags", &version, "-o"])
            .arg(&out)
            .arg(".")
            .status()
            .is_ok_and(|s| s.success());
    if !built {
        assert!(goos.is_empty() || env::var_os("YABCCF_RUNNER_REQUIRED").is_none(), "the computer runner did not build (is Go installed?)");
        fs::write(&out, []).expect("runner.bin");
        if !goos.is_empty() {
            println!("cargo:warning=building without the computer runner");
        }
    }
}
