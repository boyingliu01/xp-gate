'use strict';
/**
 * The language registry: which languages xp-gate knows, and how to recognise and
 * check each one.
 *
 * Data only -- no filesystem access, no functions. It moved out of
 * `language-tools.js` so that file fits its line ceiling; the shape is unchanged, so
 * this is a move rather than a redesign.
 *
 * Each entry declares:
 *   name          display name
 *   configFiles   manifests that PROVE the language is present (glob `*` allowed)
 *   extensions    file extensions, consulted ONLY when configFiles is empty --
 *                 extension lists are broad (IaC lists yaml), so matching on them for
 *                 a config-driven language would make every CI YAML an
 *                 Infrastructure-as-Code project (#468)
 *   tools         checkers, each with `gates`, an `install` map per platform, and
 *                 `optional`
 */

/**
 * Build one tool entry, filling in the four shapes that repeat 30 times.
 *
 * The repetition is structural: every tool declares the same five keys, and ~26%
 * of this file was that skeleton. A factory emits the SAME object shape --
 * consumers read plain data -- while leaving the per-tool facts (name, command,
 * gates, install) visible at the call site, which is what a reader compares.
 *
 * `install` is either one command for every platform or an explicit
 * `{ darwin, linux, win32 }` map. The map form stays visible at the call site, so
 * the platforms that genuinely differ still read as different.
 *
 * @param {string} name tool name as resolved on PATH
 * @param {string} checkCmd version probe
 * @param {string[]} gates the gates that consume this tool
 * @param {string|Record<string,string>} install command or per-platform map
 * @param {boolean} [optional] defaults to false -- a tool the gates rely on
 * @returns {{name:string, checkCmd:string, install:object, optional:boolean, gates:string[]}}
 */
function tool(name, checkCmd, gates, install, optional = false) {
  const installMap = typeof install === 'string'
    ? { darwin: install, linux: install, win32: install }
    : install;
  return { name, checkCmd, install: installMap, optional, gates };
}

/**
 * The rustup bootstrap, identical on every unix-like platform (#829).
 *
 * Hoisted rather than written twice: the same string in two entries is duplicated
 * code that the two copies would then be edited independently.
 */
const RUSTUP_INSTALL_UNIX = 'curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs | sh';

const LANGUAGE_REGISTRY = {
  typescript: {
    name: 'TypeScript/JavaScript',
    extensions: ['ts', 'tsx', 'js', 'jsx', 'mjs'],
    configFiles: ['package.json', 'tsconfig.json'],
    tools: [
      tool('eslint', 'eslint --version', ['Gate 1 (Code Quality)'], 'npm install -g eslint', false),
      tool('@archlinter/cli', 'npx --no-install archlint --version', ['Gate 4 (Architecture)'], 'npm install --save-dev @archlinter/cli', true),
      tool('dependency-cruiser', 'npx --no-install depcruise --version', ['Gate 4 (Architecture)'], 'npm install --save-dev dependency-cruiser', true),
    ],
  },

  python: {
    name: 'Python',
    extensions: ['py'],
    configFiles: ['pyproject.toml', 'setup.py', 'requirements.txt', 'Pipfile'],
    tools: [
      tool('mypy', 'mypy --version', ['Gate 1 (Code Quality)'], 'pip install --upgrade mypy', false),
      {
        name: 'ruff',
        checkCmd: 'ruff --version',
        install: {
          darwin: 'pip install --upgrade ruff',
          linux: 'pip install --upgrade ruff',
          win32: 'pip install --upgrade ruff',
        },
        optional: true, // fallback to flake8
        gates: ['Gate 1 (Code Quality)'],
      },
      {
        name: 'flake8',
        checkCmd: 'flake8 --version',
        install: {
          darwin: 'pip install --upgrade flake8',
          linux: 'pip install --upgrade flake8',
          win32: 'pip install --upgrade flake8',
        },
        optional: true, // fallback if no ruff
        gates: ['Gate 1 (Code Quality)'],
      },
      tool('pytest', 'pytest --version', ['Gate 5 (Tests + Coverage)'], 'pip install --upgrade pytest', false),
      tool('black', 'black --version', ['Gate 1 (Code Formatting)'], 'pip install --upgrade black', true),
      tool('import-linter', 'lint-imports --version', ['Gate 4 (Architecture)'], 'pip install --upgrade import-linter', true),
    ],
  },

  java: {
    name: 'Java',
    extensions: ['java'],
    configFiles: ['pom.xml', 'build.gradle', 'build.gradle.kts'],
    tools: [
      {
        name: 'mvn',
        checkCmd: 'mvn --version',
        install: {
          darwin: 'brew install maven',
          linux: 'apt-get install maven || yum install maven',
          win32: 'winget install Apache.Maven',
        },
        optional: true, // only if Maven project
        gates: ['Gate 1 (Build)'],
      },
      {
        name: 'gradle',
        checkCmd: 'gradle --version',
        install: {
          darwin: 'brew install gradle',
          linux: 'apt-get install gradle || yum install gradle',
          win32: 'winget install Gradle.Gradle',
        },
        optional: true, // only if Gradle project
        gates: ['Gate 1 (Build)'],
      },
      tool('checkstyle', 'checkstyle --version', ['Gate 1 (Code Quality)'], { darwin: 'brew install checkstyle', linux: 'apt-get install checkstyle', win32: 'choco install checkstyle' }, true),
      tool('pmd', 'pmd --version', ['Gate 1 (Code Quality)'], { darwin: 'brew install pmd', linux: 'apt-get install pmd', win32: 'choco install pmd' }, true),
      {
        // A BUILD dependency, not a CLI: there is no `archunit` binary to probe,
        // so checkCmd cannot work here. Detected by scanning the build files.
        name: 'archunit',
        detectBy: 'build-file',
        install: {
          darwin: 'add "com.tngtech.archunit:archunit-junit5" to pom.xml / build.gradle',
          linux: 'add "com.tngtech.archunit:archunit-junit5" to pom.xml / build.gradle',
          win32: 'add "com.tngtech.archunit:archunit-junit5" to pom.xml / build.gradle',
        },
        optional: true,
        gates: ['Gate 4 (Architecture)'],
      },
    ],
  },

  go: {
    name: 'Go',
    extensions: ['go'],
    configFiles: ['go.mod', 'go.sum'],
    tools: [
      tool('go', 'go version', ['Gate 1 (Build + Quality)'], { darwin: 'brew install go', linux: 'apt-get install golang || yum install golang', win32: 'winget install GoLang.Go' }, false),
      tool('golangci-lint', 'golangci-lint --version', ['Gate 1 (Code Quality)'], { darwin: 'brew install golangci-lint', linux: 'go install github.com/golangci/golangci-lint/cmd/golangci-lint@latest', win32: 'go install github.com/golangci/golangci-lint/cmd/golangci-lint@latest' }, true),
      tool('arch-go', 'arch-go --version', ['Gate 4 (Architecture)'], 'go install github.com/fdaines/arch-go@latest', true),
    ],
  },

  kotlin: {
    name: 'Kotlin',
    extensions: ['kt', 'kts'],
    configFiles: ['build.gradle', 'build.gradle.kts', 'pom.xml'],
    tools: [
      tool('gradle', 'gradle --version', ['Gate 1 (Build)'], { darwin: 'brew install gradle', linux: 'apt-get install gradle', win32: 'winget install Gradle.Gradle' }, true),
      tool('ktlint', 'ktlint --version', ['Gate 1 (Code Quality)'], { darwin: 'brew install ktlint', linux: 'curl -sSLO https://github.com/pinterest/ktlint/releases/latest/download/ktlint && chmod +x ktlint', win32: 'choco install ktlint' }, true),
      {
        // Konsist is a build dependency too -- see the Java ArchUnit note above.
        name: 'konsist',
        detectBy: 'build-file',
        install: {
          darwin: 'add "com.lemonappdev:konsist" to build.gradle(.kts)',
          linux: 'add "com.lemonappdev:konsist" to build.gradle(.kts)',
          win32: 'add "com.lemonappdev:konsist" to build.gradle(.kts)',
        },
        optional: true,
        gates: ['Gate 4 (Architecture)'],
      },
    ],
  },

  // #730: C# was supported by every gate (adapter, principles engine, Gate 4/5/6/10/13
  // arms) but absent here, so `detect-languages` produced a config WITHOUT csharp.
  // A hook that reads the generated config trusts it and does not fall back to
  // extension sniffing, so C# was never routed — the whole feature was invisible in
  // exactly the mixed .NET+JS repos it targets (the dsh-aot-runner shape: .csproj plus
  // ~900 lines of JS). Registry membership is what makes detection emit the entry.
  csharp: {
    name: 'C#/.NET',
    extensions: ['cs', 'csx'],
    // `.csproj`/`.sln` are SUFFIXES of project-specific filenames (Foo.csproj), so
    // they must be written as globs — the matcher only globs entries containing '*'
    // and otherwise stats the exact name, which would never find DshAotRunner.csproj.
    // Directory.Build.props carries repo-wide MSBuild settings; global.json pins the
    // SDK, so a repo with only that plus sources still deserves the C# arm.
    configFiles: ['*.csproj', '*.sln', '*.csproj.user', 'Directory.Build.props', 'global.json'],
    tools: [
      {
        // The adapter drives everything through the SDK: `dotnet format` for Gate 1,
        // `dotnet build -warnaserror` for Gate 13, `dotnet test` for Gate 5.
        name: 'dotnet',
        checkCmd: 'dotnet --version',
        install: {
          darwin: 'brew install --cask dotnet-sdk',
          linux: 'See https://learn.microsoft.com/dotnet/core/install/linux',
          win32: 'winget install Microsoft.DotNet.SDK.8',
        },
        optional: false,
        gates: ['Gate 1 (Code Quality)', 'Gate 5 (Tests + Coverage)', 'Gate 13 (Compiler Strictness)'],
      },
      // No second C# entry for coverage. `dotnet test --collect` supplies it, and
      // the only project-provided detector this module implements is
      // `detectBy: 'build-file'`, which reads ARCH_DEPENDENCY_COORDINATES — a table
      // with no C# entry. Listing coverlet under a detectBy value nothing consumes
      // would make check-tools probe a tool with no checkCmd and report a
      // permanently-missing entry for a dependency that is already satisfied.
    ],
  },

  swift: {
    name: 'Swift',
    extensions: ['swift'],
    configFiles: ['Package.swift', 'project.xcodeproj', 'project.pbxproj'],
    tools: [
      tool('swift', 'swift --version', ['Gate 1 (Build + Quality)'], { darwin: 'xcode-select --install', linux: 'See https://swift.org/download/', win32: 'See https://swift.org/download/' }, false),
      tool('swiftlint', 'swiftlint --version', ['Gate 1 (Code Quality)'], { darwin: 'brew install swiftlint', linux: 'See https://github.com/realm/SwiftLint', win32: 'See https://github.com/realm/SwiftLint' }, true),
    ],
  },

  // #846: Objective-C had a full runtime (githooks/adapters/objectivec.sh) and
  // was recognised by every GATE-layer list -- Gate 1's short-circuit, Gate 3's
  // lizard population, Gate 4's PRINCIPLES_FILES, Gate 5's CODE_EXTENSIONS,
  // Gate 10's SEMGREP_FILES, lib/docs-only.sh -- yet was absent HERE. That is
  // #730's shape exactly: `detect-languages` writes a config without it, the
  // hook trusts that config and does NOT fall back to extension sniffing, so an
  // Objective-C repo was never routed. Registry membership, not gate support, is
  // what makes a language reachable.
  //
  // Detection keys off Xcode manifests and NOT off the `.m`/`.mm` extension.
  // `.m` is also MATLAB's, and `configFiles` is non-empty here on purpose:
  // detectProjectLanguages only consults the extension fallback when
  // `configFiles.length === 0`, so listing a manifest both enables detection and
  // structurally prevents a MATLAB checkout from being reported as Objective-C.
  // `*.pbxproj` is globbed because the project file lives inside
  // `<name>.xcodeproj/`, not at the repo root.
  objectivec: {
    name: 'Objective-C',
    extensions: ['m', 'mm'],
    configFiles: ['Podfile', 'Package.swift', '*.xcodeproj', '*.pbxproj'],
    tools: [
      tool('clang', 'clang --version', ['Gate 1 (Build + Quality)'], { darwin: 'xcode-select --install', linux: 'apt install clang', win32: 'See https://clang.llvm.org/get_started.html' }, false),
    ],
  },

  // #731: PHP. `configFiles` is non-empty on purpose, for the same structural
  // reason as objectivec below -- detectProjectLanguages only consults the
  // extension fallback when `configFiles.length === 0`, so a manifest keeps the
  // signal anchored to a real project rather than to a stray .php file.
  // composer.json is listed first but is NOT treated as exclusive: unlike a
  // .csproj, it coexists happily with package.json in JS repos that shell out for
  // one build step. The Gate 0 detection arm keys off `.php` extensions instead.
  php: {
    name: 'PHP',
    extensions: ['php', 'phtml'],
    configFiles: ['composer.json', 'phpunit.xml', 'phpunit.xml.dist', 'phpstan.neon'],
    tools: [
      tool('php', 'php --version', ['Gate 1 (Build + Quality)', 'Gate 5 (Coverage)'], { darwin: 'brew install php', linux: 'sudo apt install php-cli composer', win32: 'scoop install php composer' }, false),
      tool('composer', 'composer --version', ['Gate 1 (Build + Quality)'], { darwin: 'brew install composer', linux: 'See https://getcomposer.org/download/', win32: 'scoop install composer' }, false),
      tool('phpstan', 'php vendor/bin/phpstan --version', ['Gate 1 (Build + Quality)'], 'composer require --dev phpstan/phpstan', false),
      tool('phpcs', 'php vendor/bin/phpcs --version', ['Gate 1 (Build + Quality)'], 'composer require --dev squizlabs/php_codesniffer', false),
      {
        name: 'pcov',
        checkCmd: 'php -r "exit(extension_loaded(\'pcov\')?0:1);"',
        install: {
          darwin: 'pecl install pcov',
          linux: 'pecl install pcov',
          win32: 'php_pcov.dll from https://windows.php.net/downloads/pecl/releases/pcov/ (must match the PHP build: ts vs nts)',
        },
        // Coverage is Gate 5's business; a missing driver makes coverage
        // unmeasurable, which the adapter reports as BLOCK rather than 0%.
        optional: true,
        gates: ['Gate 5 (Coverage)'],
      },
    ],
  },

  dart: {
    name: 'Dart',
    extensions: ['dart'],
    configFiles: ['pubspec.yaml'],
    tools: [
      tool('dart', 'dart --version', ['Gate 1 (Build + Quality)'], { darwin: 'brew tap dart-lang/dart && brew install dart', linux: 'See https://dart.dev/get-dart', win32: 'winget install Dart-Dart.dart' }, false),
    ],
  },

  rust: {
    name: 'Rust',
    extensions: ['rs'],
    // Cargo.toml, not the extension: one .rs file is not a Rust project, and an
    // extension match would classify generated Rust inside another ecosystem's
    // tree as a project of its own -- the argument #468 made for IaC.
    configFiles: ['Cargo.toml'],
    tools: [
      tool('cargo', 'cargo --version', ['Gate 1 (Code Quality)', 'Gate 5 (Tests + Coverage)'],
        { darwin: RUSTUP_INSTALL_UNIX, linux: RUSTUP_INSTALL_UNIX, win32: 'winget install Rustlang.Rustup' }, false),
      // Optional at the TOOL level, but Gate 5 blocks when it is absent: the Rust
      // adapter returns 2 rather than reporting "no tests". Declaring it here lets
      // `doctor` and `install-tools` name the gap before a commit discovers it.
      tool('cargo-llvm-cov', 'cargo llvm-cov --version', ['Gate 5 (Coverage)'], 'cargo install cargo-llvm-cov', true),
      {
        // #1189: archunit is a Rust crate, not a CLI; there is no binary to probe.
        // Detected by scanning Cargo.toml, like Java ArchUnit and Kotlin Konsist.
        name: 'archunit',
        detectBy: 'build-file',
        install: {
          darwin: 'cargo add --dev archunit',
          linux: 'cargo add --dev archunit',
          win32: 'cargo add --dev archunit',
        },
        optional: true,
        gates: ['Gate 4 (Architecture)'],
      },
    ],
  },

  flutter: {
    name: 'Flutter',
    extensions: ['dart'],
    configFiles: ['pubspec.yaml'],
    tools: [
      tool('flutter', 'flutter --version', ['Gate 1 (Build + Quality)'], { darwin: 'brew install --cask flutter', linux: 'See https://flutter.dev/docs/get-started/install', win32: 'winget install Flutter.Flutter' }, false),
    ],
  },

  cpp: {
    name: 'C/C++',
    extensions: ['cpp', 'cxx', 'cc', 'c', 'hpp', 'h'],
    configFiles: ['CMakeLists.txt', 'Makefile', 'conanfile.txt', 'vcpkg.json'],
    tools: [
      tool('cmake', 'cmake --version', ['Gate 1 (Build)'], { darwin: 'brew install cmake', linux: 'apt-get install cmake || yum install cmake', win32: 'winget install Kitware.CMake' }, true),
      tool('clang-tidy', 'clang-tidy --version', ['Gate 1 (Code Quality)'], { darwin: 'brew install llvm', linux: 'apt-get install clang-tidy', win32: 'See LLVM installer' }, true),
    ],
  },

  shell: {
    name: 'Shell',
    extensions: ['sh', 'bash'],
    configFiles: [],
    tools: [
      tool('shellcheck', 'shellcheck --version', ['Gate 1 (Code Quality)'], { darwin: 'brew install shellcheck', linux: 'apt-get install shellcheck || yum install shellcheck', win32: 'winget install ShellCheck.ShellCheck' }, true),
    ],
  },

  powershell: {
    name: 'PowerShell',
    extensions: ['ps1', 'psm1', 'psd1'],
    configFiles: [],
    tools: [
      tool('pwsh', 'pwsh --version', ['Gate 1 (Build + Quality)'], { darwin: 'brew install --cask powershell', linux: 'apt-get install powershell || yum install powershell', win32: 'winget install Microsoft.PowerShell' }, false),
      tool('psscriptanalyzer', 'pwsh -Command "Get-Module -List PSScriptAnalyzer"', ['Gate 1 (Code Quality)'], 'pwsh -Command "Install-Module -Name PSScriptAnalyzer -Force"', true),
    ],
  },

  iac: {
    name: 'Infrastructure as Code',
    extensions: ['tf', 'tfvars', 'yaml', 'yml'],
    configFiles: ['*.tf', 'docker-compose*.yaml', 'k8s/*.yaml'],
    tools: [
      tool('terraform', 'terraform --version', ['Gate 7 (IaC Security)'], { darwin: 'brew install terraform', linux: 'See https://developer.hashicorp.com/terraform/downloads', win32: 'winget install Hashicorp.Terraform' }, true),
      tool('tflint', 'tflint --version', ['Gate 7 (IaC Security)'], { darwin: 'brew install tflint', linux: 'See https://github.com/terraform-linters/tflint', win32: 'See https://github.com/terraform-linters/tflint' }, true),
    ],
  },
};

module.exports = { LANGUAGE_REGISTRY };
