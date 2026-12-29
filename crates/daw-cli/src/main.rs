use std::process::ExitCode;

fn main() -> ExitCode {
    ExitCode::from(daw_cli::cli::main_with_args(std::env::args_os().collect()))
}
