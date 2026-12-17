mod protocol;

#[cfg(target_os = "linux")]
mod paths;
#[cfg(target_os = "linux")]
mod server;
#[cfg(target_os = "linux")]
mod supervisor;
#[cfg(target_os = "linux")]
mod systemd;

const HELPER_VERSION: &str = match option_env!("CLASH_PARTY_HELPER_VERSION") {
    Some(v) => v,
    None => env!("CARGO_PKG_VERSION"),
};

fn fatal(msg: impl AsRef<str>) -> ! {
    eprintln!("{}", msg.as_ref());
    std::process::exit(1);
}

#[cfg(target_os = "linux")]
fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 {
        fatal(
            "usage: clash-party-helper <serve|install|authorize-core|refresh-unit|uninstall|version>",
        );
    }

    let rest = &args[2..];
    match args[1].as_str() {
        "version" => println!("{HELPER_VERSION}"),
        "install" => {
            if let Err(err) = systemd::run_install(rest) {
                fatal(format!("install failed: {err}"));
            }
        }
        "authorize-core" => {
            if let Err(err) = systemd::run_authorize_core(rest) {
                fatal(format!("authorize-core failed: {err}"));
            }
        }
        "refresh-unit" => {
            if let Err(err) = systemd::run_refresh_unit(rest) {
                fatal(format!("refresh-unit failed: {err}"));
            }
        }
        "uninstall" => {
            if let Err(err) = systemd::run_uninstall(rest) {
                fatal(format!("uninstall failed: {err}"));
            }
        }
        "serve" => {
            if let Err(err) = server::run_serve(rest, HELPER_VERSION) {
                fatal(format!("serve failed: {err}"));
            }
        }
        other => fatal(format!("unknown subcommand {other:?}")),
    }
}

#[cfg(not(target_os = "linux"))]
fn main() {
    let _ = (protocol::PROTOCOL_VERSION, HELPER_VERSION);
    fatal("clash-party-helper is currently supported on Linux only");
}
