#[allow(dead_code)]
mod protocol;

#[cfg(target_os = "linux")]
#[allow(dead_code)]
mod paths;

const HELPER_VERSION: &str = match option_env!("CLASH_PARTY_HELPER_VERSION") {
    Some(v) => v,
    None => env!("CARGO_PKG_VERSION"),
};

fn main() {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("version") => println!("{HELPER_VERSION}"),
        Some(other) => {
            eprintln!("clash-party-helper: subcommand {other:?} not yet wired");
            std::process::exit(1);
        }
        None => {
            eprintln!(
                "usage: clash-party-helper <serve|install|authorize-core|refresh-unit|uninstall|version>"
            );
            std::process::exit(1);
        }
    }
}
