import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { pathToFileURL } from 'url'

const ELF_MACHINE = {
  x64: 62, // EM_X86_64
  ia32: 3, // EM_386
  arm64: 183 // EM_AARCH64
}

const RUST_ARCH_MAP = {
  x64: 'x86_64',
  arm64: 'aarch64',
  ia32: 'i686'
}

export function assertElfMachine(filePath, targetArch) {
  const fd = fs.openSync(filePath, 'r')
  const header = Buffer.alloc(20)
  try {
    const bytesRead = fs.readSync(fd, header, 0, 20, 0)
    if (bytesRead < 20) {
      throw new Error(`truncated ELF header in: ${filePath}`)
    }
  } finally {
    fs.closeSync(fd)
  }
  if (header.toString('ascii', 0, 4) !== '\x7fELF') {
    throw new Error(`not a valid ELF file: ${filePath}`)
  }
  const machine = header.readUInt16LE(18)
  const expected = ELF_MACHINE[targetArch]
  if (expected !== undefined && machine !== expected) {
    throw new Error(
      `architecture mismatch for "${filePath}": expected ${targetArch} (ELF machine ${expected}), got ${machine}`
    )
  }
}

function hasRustTargetStd(target) {
  try {
    const libdir = execFileSync('rustc', ['--print', 'target-libdir', '--target', target], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    if (!libdir || !fs.existsSync(libdir)) {
      return false
    }
    return fs.readdirSync(libdir).some((name) => name.startsWith('libstd-'))
  } catch {
    return false
  }
}

function resolveRustTarget(targetArch, rustArch) {
  const muslTarget = `${rustArch}-unknown-linux-musl`
  const requireStaticMusl =
    process.env.CLASH_PARTY_HELPER_STATIC_MUSL === '1' || targetArch !== process.arch
  if (requireStaticMusl || hasRustTargetStd(muslTarget)) {
    return muslTarget
  }
  return null
}

export function buildLinuxHelper({
  cwd = process.cwd(),
  targetArch = process.arch,
  strict = Boolean(process.env.CI)
} = {}) {
  const rustArch = RUST_ARCH_MAP[targetArch]
  if (!rustArch) {
    throw new Error(`unsupported Linux helper architecture: ${targetArch}`)
  }

  try {
    execFileSync('cargo', ['--version'], { stdio: 'ignore' })
  } catch (error) {
    if (!strict && error && error.code === 'ENOENT') {
      console.warn('[WARN]: Rust toolchain (cargo) not found, skipping clash-party-helper build')
      return
    }
    throw new Error('Rust toolchain (cargo) is required to build clash-party-helper')
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf-8'))
  const helperSrcDir = path.join(cwd, 'services', 'helper')
  const outDir = path.join(cwd, 'extra', 'helper')
  const targetPath = path.join(outDir, 'clash-party-helper')
  const selectedTarget = resolveRustTarget(targetArch, rustArch)

  const cargoArgs = ['build', '--release', '--locked']
  if (selectedTarget) {
    cargoArgs.push('--target', selectedTarget)
  }

  const buildEnv = {
    ...process.env,
    CLASH_PARTY_HELPER_VERSION: pkg.version
  }
  delete buildEnv.CARGO_BUILD_TARGET
  if (
    selectedTarget === 'aarch64-unknown-linux-musl' &&
    process.arch !== 'arm64' &&
    !buildEnv.CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER
  ) {
    buildEnv.CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER = 'aarch64-linux-gnu-gcc'
  }

  fs.mkdirSync(outDir, { recursive: true })
  if (fs.existsSync(targetPath)) {
    fs.rmSync(targetPath)
  }

  execFileSync('cargo', cargoArgs, {
    cwd: helperSrcDir,
    env: buildEnv,
    stdio: 'inherit'
  })

  const cargoTargetDir = process.env.CARGO_TARGET_DIR
    ? path.resolve(helperSrcDir, process.env.CARGO_TARGET_DIR)
    : path.join(helperSrcDir, 'target')
  const builtBinaryPath = selectedTarget
    ? path.join(cargoTargetDir, selectedTarget, 'release', 'clash-party-helper')
    : path.join(cargoTargetDir, 'release', 'clash-party-helper')

  fs.copyFileSync(builtBinaryPath, targetPath)
  fs.chmodSync(targetPath, 0o755)
  assertElfMachine(targetPath, targetArch)
  process.stdout.write(
    `[INFO]: clash-party-helper (${targetArch}${selectedTarget ? `, ${selectedTarget}` : ''}) finished\n`
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argArch = process.argv[2]?.replace(/^--/, '') || process.env.npm_config_arch || process.arch
  buildLinuxHelper({ targetArch: argArch, strict: true })
}
