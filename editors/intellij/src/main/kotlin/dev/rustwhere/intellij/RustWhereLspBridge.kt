package dev.rustwhere.intellij

import com.intellij.execution.runners.ExecutionEnvironment
import com.intellij.execution.runners.ProgramRunner
import com.intellij.execution.ui.RunContentDescriptor
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.project.Project

internal object RustWhereLspBridge {
    private val log = Logger.getInstance(RustWhereLspBridge::class.java)

    fun isLsp4ijAvailable(): Boolean = runCatching {
        Class.forName("com.redhat.devtools.lsp4ij.LanguageServerManager")
        true
    }.getOrDefault(false)

    fun restartLspServer(project: Project): Boolean {
        if (!isLsp4ijAvailable()) return false
        return try {
            val mgr = com.redhat.devtools.lsp4ij.LanguageServerManager.getInstance(project)
            mgr.stop("rustwhereLsp")
            mgr.start("rustwhereLsp")
            true
        } catch (t: Throwable) {
            log.warn("Failed to restart rustwhereLsp", t)
            false
        }
    }

    fun startDirectDebugSession(
        environment: ExecutionEnvironment,
        runner: ProgramRunner<*>,
        workDir: String,
        cargoBuildArgs: List<String>,
        packageName: String?,
        filterTargetName: String?,
        targetKind: String?,
        programArgs: List<String>,
        envMap: Map<String, String>,
        passParentEnvs: Boolean,
        sourceFile: String?
    ): RunContentDescriptor {
        return RustWhereDapLauncher.startDirectDebugSession(
            environment = environment,
            runner = runner,
            workDir = workDir,
            cargoBuildArgs = cargoBuildArgs,
            packageName = packageName,
            filterTargetName = filterTargetName,
            targetKind = targetKind,
            programArgs = programArgs,
            envMap = envMap,
            passParentEnvs = passParentEnvs,
            sourceFile = sourceFile
        )
    }

    fun debugCargoTarget(project: Project, crate: CargoCrateInfo, target: CargoTargetInfo): Boolean {
        if (!isLsp4ijAvailable()) return false
        return try {
            RustWhereDapLauncher.debugCargoTarget(project, crate, target)
        } catch (t: Throwable) {
            log.warn("Failed to launch DAP debug session", t)
            false
        }
    }

    fun debugCargoArgs(
        project: Project,
        configName: String,
        workDir: String,
        cargoBuildArgs: List<String>,
        filterTargetName: String?,
        programArgs: List<String>,
        sourceFile: String?
    ): Boolean {
        if (!isLsp4ijAvailable()) return false
        return try {
            RustWhereDapLauncher.debugCargoArgs(
                project = project,
                configName = configName,
                workDir = workDir,
                cargoBuildArgs = cargoBuildArgs,
                filterTargetName = filterTargetName,
                programArgs = programArgs,
                sourceFile = sourceFile
            )
        } catch (t: Throwable) {
            log.warn("Failed to launch DAP debug session", t)
            false
        }
    }
}
