package dev.rustwhere.intellij

import com.intellij.execution.configurations.GeneralCommandLine
import com.intellij.execution.configurations.PathEnvironmentVariableUtil
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption

internal object RustWhereBinaryResolver {
    fun commandLine(executable: String, args: List<String>, workDir: String?): GeneralCommandLine {
        val resolved = resolveExecutable(executable)
        val cmd = GeneralCommandLine(resolved).withParameters(args)
        if (!workDir.isNullOrBlank()) {
            cmd.withWorkDirectory(workDir)
        }
        val extraDirs = buildExtraPathDirs()
        val currentPath = System.getenv("PATH") ?: ""
        val mergedPath = (extraDirs + currentPath.split(File.pathSeparator))
            .filter { it.isNotBlank() }
            .distinct()
            .joinToString(File.pathSeparator)
        cmd.withEnvironment("PATH", mergedPath)
        return cmd
    }

    fun resolveExecutable(name: String): String {
        PathEnvironmentVariableUtil.findInPath(name)?.let { return it.absolutePath }
        val home = System.getProperty("user.home")
        val exeSuffix = if (System.getProperty("os.name").lowercase().contains("win")) ".exe" else ""
        val candidates = when (name) {
            "rustwhere" -> listOf(
                "$home/.cargo/bin/rustwhere$exeSuffix",
                "$home/.rustwhere/bin/rustwhere$exeSuffix",
                "/opt/homebrew/bin/rustwhere",
                "/usr/local/bin/rustwhere"
            )
            "rust-analyzer" -> listOf(
                "$home/.cargo/bin/rust-analyzer$exeSuffix",
                "$home/.rustup/toolchains/stable-aarch64-apple-darwin/bin/rust-analyzer",
                "$home/.rustup/toolchains/stable-x86_64-apple-darwin/bin/rust-analyzer",
                "/opt/homebrew/bin/rust-analyzer",
                "/usr/local/bin/rust-analyzer"
            )
            "rustup" -> listOf(
                "$home/.cargo/bin/rustup$exeSuffix",
                "/opt/homebrew/bin/rustup",
                "/usr/local/bin/rustup"
            )
            "adb" -> listOf(
                "${System.getenv("ANDROID_HOME") ?: ""}/platform-tools/adb$exeSuffix",
                "${System.getenv("ANDROID_SDK_ROOT") ?: ""}/platform-tools/adb$exeSuffix",
                "$home/Library/Android/sdk/platform-tools/adb$exeSuffix",
                "$home/Android/Sdk/platform-tools/adb$exeSuffix"
            )
            else -> emptyList()
        }
        for (path in candidates) {
            if (path.isNotBlank()) {
                val f = File(path)
                if (f.isFile && f.canExecute()) {
                    return f.absolutePath
                }
            }
        }
        if (name == "rustwhere") {
            extractBundledRustWhere()?.let { return it }
        }
        return name
    }

    fun extractBundledRustWhere(): String? {
        val osName = System.getProperty("os.name").lowercase()
        val osArch = System.getProperty("os.arch").lowercase()
        val platformKey = when {
            osName.contains("mac") && (osArch.contains("aarch64") || osArch.contains("arm64")) -> "darwin-arm64"
            osName.contains("mac") -> "darwin-x64"
            osName.contains("linux") && (osArch.contains("aarch64") || osArch.contains("arm64")) -> "linux-arm64"
            osName.contains("linux") -> "linux-x64"
            osName.contains("win") -> "win32-x64"
            else -> return null
        }
        val exeName = if (platformKey.startsWith("win32")) "rustwhere.exe" else "rustwhere"
        val resourcePath = "/bin/$platformKey/$exeName"
        val stream = RustWhereBinaryResolver::class.java.getResourceAsStream(resourcePath) ?: return null
        val targetDir = File(System.getProperty("user.home"), ".rustwhere/bin")
        if (!targetDir.exists()) {
            targetDir.mkdirs()
        }
        val targetFile = File(targetDir, exeName)
        stream.use { input ->
            Files.copy(input, targetFile.toPath(), StandardCopyOption.REPLACE_EXISTING)
        }
        targetFile.setExecutable(true, false)
        return targetFile.absolutePath
    }

    private fun buildExtraPathDirs(): List<String> {
        val home = System.getProperty("user.home")
        return listOfNotNull(
            "$home/.rustwhere/bin",
            "$home/.cargo/bin",
            "/opt/homebrew/bin",
            "/usr/local/bin",
            System.getenv("ANDROID_HOME")?.takeIf { it.isNotBlank() }?.let { "$it/platform-tools" },
            System.getenv("ANDROID_SDK_ROOT")?.takeIf { it.isNotBlank() }?.let { "$it/platform-tools" },
            "$home/Library/Android/sdk/platform-tools",
            "$home/Android/Sdk/platform-tools"
        )
    }
}
