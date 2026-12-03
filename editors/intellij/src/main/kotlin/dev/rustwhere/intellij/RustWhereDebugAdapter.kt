package dev.rustwhere.intellij

import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import com.intellij.execution.ProgramRunnerUtil
import com.intellij.execution.RunManager
import com.intellij.execution.configurations.ConfigurationType
import com.intellij.execution.configurations.GeneralCommandLine
import com.intellij.execution.configurations.RunConfigurationOptions
import com.intellij.execution.executors.DefaultDebugExecutor
import com.intellij.execution.process.OSProcessHandler
import com.intellij.execution.process.ProcessHandler
import com.intellij.execution.runners.ExecutionEnvironment
import com.intellij.openapi.fileTypes.FileType
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.VirtualFile
import com.redhat.devtools.lsp4ij.dap.DebugMode
import com.redhat.devtools.lsp4ij.dap.LaunchConfiguration
import com.redhat.devtools.lsp4ij.dap.configurations.DAPRunConfiguration
import com.redhat.devtools.lsp4ij.dap.configurations.DAPRunConfigurationOptions
import com.redhat.devtools.lsp4ij.dap.descriptors.DebugAdapterDescriptor
import com.redhat.devtools.lsp4ij.dap.descriptors.DebugAdapterDescriptorFactory
import java.io.File

class RustWhereDebugAdapterDescriptorFactory : DebugAdapterDescriptorFactory() {
    override fun createDebugAdapterDescriptor(
        options: RunConfigurationOptions,
        environment: ExecutionEnvironment
    ): DebugAdapterDescriptor = RustWhereDebugAdapterDescriptor(options, environment, this)

    override fun isDebuggableFile(file: VirtualFile, project: Project): Boolean {
        val ext = file.extension?.lowercase()
        return ext == "rs" || file.name == "Cargo.toml"
    }

    override fun getLaunchConfigurations(): List<LaunchConfiguration> = listOf(
        LaunchConfiguration(
            "cargo-bin",
            "Debug Cargo Binary",
            """{"type":"rustwhere","request":"launch","cargo":{"args":["build"],"cwd":"${'$'}{workspaceFolder}"}}""",
            DebugMode.LAUNCH
        ),
        LaunchConfiguration(
            "cargo-test",
            "Debug Cargo Tests",
            """{"type":"rustwhere","request":"launch","cargo":{"args":["test","--no-run"],"cwd":"${'$'}{workspaceFolder}"}}""",
            DebugMode.LAUNCH
        )
    )
}

class RustWhereDebugAdapterDescriptor(
    options: RunConfigurationOptions,
    environment: ExecutionEnvironment,
    private val factory: RustWhereDebugAdapterDescriptorFactory
) : DebugAdapterDescriptor(options, environment, factory.serverDefinition) {

    override fun startServer(): ProcessHandler {
        val project = environment.project
        val opts = options as? DAPRunConfigurationOptions
        val workDir = opts?.getResolvedWorkingDirectory(project)?.takeIf { it.isNotBlank() }
            ?: project.basePath
        val args = mutableListOf("dap")
        if (!workDir.isNullOrBlank()) {
            args.add("--workspace")
            args.add(workDir)
        }
        val cmd: GeneralCommandLine = RustWhereBinaryResolver.commandLine("rustwhere", args, workDir)
        return OSProcessHandler(cmd)
    }

    override fun getDapParameters(): Map<String, Any> {
        val opts = options as? DAPRunConfigurationOptions
        val project = environment.project
        val workDir = opts?.getResolvedWorkingDirectory(project)?.takeIf { it.isNotBlank() }
            ?: project.basePath
            ?: "."
        val raw = opts?.dapParameters?.trim().orEmpty()
        if (raw.isNotEmpty()) {
            val mapType = object : TypeToken<MutableMap<String, Any>>() {}.type
            val parsed: MutableMap<String, Any>? = runCatching {
                Gson().fromJson<MutableMap<String, Any>>(raw, mapType)
            }.getOrNull()
            if (parsed != null) {
                parsed.putIfAbsent("type", "rustwhere")
                parsed.putIfAbsent("request", "launch")
                return parsed
            }
        }
        return mapOf(
            "type" to "rustwhere",
            "request" to "launch",
            "cargo" to mapOf(
                "args" to listOf("build"),
                "cwd" to workDir
            )
        )
    }

    override fun getFileType(): FileType = RustFileType.INSTANCE
}

internal object RustWhereDapLauncher {
    fun debugCargoTarget(project: Project, crate: CargoCrateInfo, target: CargoTargetInfo): Boolean {
        val cargoArgs = when {
            target.isExample -> listOf("build", "-p", crate.name, "--example", target.name)
            target.isTest -> listOf("test", "--no-run", "-p", crate.name, "--test", target.name)
            target.isLib -> listOf("test", "--no-run", "-p", crate.name, "--lib")
            else -> listOf("build", "-p", crate.name, "--bin", target.name)
        }
        val sourceFile = target.srcPath.takeIf { File(it).isFile } ?: crate.manifestPath
        return debugCargoArgs(
            project = project,
            configName = "RustWhere DAP: ${crate.name} (${target.name})",
            workDir = crate.crateDir,
            cargoBuildArgs = cargoArgs,
            filterTargetName = target.name,
            programArgs = emptyList(),
            sourceFile = sourceFile
        )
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
        val dapType = ConfigurationType.CONFIGURATION_TYPE_EP.extensionList.find {
            it.id == "DAPConfigurationType" || it.javaClass.name.endsWith("DAPConfigurationType")
        } ?: return false

        val factory = dapType.configurationFactories.firstOrNull() ?: return false
        val runManager = RunManager.getInstance(project)
        val existing = runManager.findConfigurationByName(configName)
        val settings = existing ?: runManager.createConfiguration(configName, factory)
        val cfg = settings.configuration as? DAPRunConfiguration ?: return false

        val cargoMap = linkedMapOf<String, Any>(
            "args" to cargoBuildArgs,
            "cwd" to workDir
        )
        if (!filterTargetName.isNullOrBlank()) {
            cargoMap["filter"] = mapOf("name" to filterTargetName)
        }
        val launchPayload = linkedMapOf<String, Any>(
            "type" to "rustwhere",
            "request" to "launch",
            "cargo" to cargoMap
        )
        if (programArgs.isNotEmpty()) {
            launchPayload["args"] = programArgs
        }
        cfg.serverId = "rustwhereDap"
        cfg.serverName = "RustWhere DAP (lldb-dap)"
        cfg.workingDirectory = workDir
        cfg.file = sourceFile?.takeIf { File(it).isFile } ?: "$workDir/Cargo.toml"
        cfg.debugMode = DebugMode.LAUNCH
        cfg.launchConfiguration = Gson().toJson(launchPayload)

        if (existing == null) {
            runManager.addConfiguration(settings)
        }

        val executor = DefaultDebugExecutor.getDebugExecutorInstance()
        ProgramRunnerUtil.executeConfiguration(settings, executor)
        return true
    }
}
