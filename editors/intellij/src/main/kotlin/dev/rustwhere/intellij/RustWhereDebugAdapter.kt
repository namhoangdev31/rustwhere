package dev.rustwhere.intellij

import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import com.intellij.execution.ExecutionException
import com.intellij.execution.ProgramRunnerUtil
import com.intellij.execution.RunManager
import com.intellij.execution.configurations.ConfigurationType
import com.intellij.execution.configurations.GeneralCommandLine
import com.intellij.execution.configurations.RunConfiguration
import com.intellij.execution.configurations.RunConfigurationOptions
import com.intellij.execution.executors.DefaultDebugExecutor
import com.intellij.execution.process.OSProcessHandler
import com.intellij.execution.process.ProcessHandler
import com.intellij.execution.runners.ExecutionEnvironment
import com.intellij.execution.runners.ProgramRunner
import com.intellij.execution.ui.RunContentDescriptor
import com.intellij.openapi.fileTypes.FileType
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.xdebugger.XDebugProcess
import com.intellij.xdebugger.XDebugProcessStarter
import com.intellij.xdebugger.XDebugSession
import com.intellij.xdebugger.XDebuggerManager
import com.redhat.devtools.lsp4ij.dap.DAPDebugProcess
import com.redhat.devtools.lsp4ij.dap.DebugAdapterManager
import com.redhat.devtools.lsp4ij.dap.DebugMode
import com.redhat.devtools.lsp4ij.dap.DebugServerWaitStrategy
import com.redhat.devtools.lsp4ij.dap.LaunchConfiguration
import com.redhat.devtools.lsp4ij.dap.configurations.DAPCommandLineState
import com.redhat.devtools.lsp4ij.dap.configurations.DAPRunConfiguration
import com.redhat.devtools.lsp4ij.dap.configurations.DAPRunConfigurationOptions
import com.redhat.devtools.lsp4ij.dap.definitions.DebugAdapterServerDefinition
import com.redhat.devtools.lsp4ij.dap.descriptors.DebugAdapterDescriptor
import com.redhat.devtools.lsp4ij.dap.descriptors.DebugAdapterDescriptorFactory
import java.io.File

private fun isRustDebuggableVirtualFile(file: VirtualFile): Boolean {
    val ext = file.extension?.lowercase()
    return ext == "rs" || file.name == "Cargo.toml"
}

class RustWhereDebugAdapterDescriptorFactory : DebugAdapterDescriptorFactory() {
    override fun createDebugAdapterDescriptor(
        options: RunConfigurationOptions,
        environment: ExecutionEnvironment
    ): DebugAdapterDescriptor = RustWhereDebugAdapterDescriptor(options, environment, serverDefinition)

    override fun isDebuggableFile(file: VirtualFile, project: Project): Boolean =
        isRustDebuggableVirtualFile(file)

    // RustWhereRunConfiguration handles Run/Debug configurations for Rust files via RustRunConfigurationProducer.
    override fun prepareConfiguration(
        configuration: RunConfiguration,
        file: VirtualFile,
        project: Project
    ): Boolean = false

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
    serverDefinition: DebugAdapterServerDefinition,
    private val extraEnv: Map<String, String> = emptyMap(),
    private val passParentEnvs: Boolean = true
) : DebugAdapterDescriptor(options, environment, serverDefinition) {

    override fun isDebuggableFile(file: VirtualFile, project: Project): Boolean =
        isRustDebuggableVirtualFile(file)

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
        if (extraEnv.isNotEmpty()) {
            cmd.withEnvironment(extraEnv)
        }
        cmd.withParentEnvironmentType(
            if (passParentEnvs) {
                GeneralCommandLine.ParentEnvironmentType.CONSOLE
            } else {
                GeneralCommandLine.ParentEnvironmentType.NONE
            }
        )
        return OSProcessHandler(cmd)
    }

    override fun getDapParameters(): Map<String, Any> {
        val opts = options as? DAPRunConfigurationOptions
        val project = environment.project
        val workDir = opts?.getResolvedWorkingDirectory(project)?.takeIf { it.isNotBlank() }
            ?: project.basePath
            ?: "."
        val raw = opts?.launchConfiguration?.trim().orEmpty()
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
            "cwd" to workDir,
            "cargo" to mapOf(
                "args" to listOf("build"),
                "cwd" to workDir
            )
        )
    }

    override fun getFileType(): FileType = RustFileType.INSTANCE
}

internal object RustWhereDapLauncher {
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
        val project = environment.project
        val serverDef = DebugAdapterManager.getInstance().getDebugAdapterServerById("rustwhereDap")
            ?: throw ExecutionException("RustWhere DAP server definition ('rustwhereDap') is not registered.")

        val resolvedSource = sourceFile?.takeIf { File(it).isFile }
            ?: resolveEntrySourceFile(workDir, packageName, filterTargetName, targetKind)
            ?: File(workDir, "Cargo.toml").absolutePath

        val launchPayload = buildLaunchPayload(
            workDir = workDir,
            cargoBuildArgs = cargoBuildArgs,
            filterTargetName = filterTargetName,
            programArgs = programArgs,
            envMap = envMap
        )

        val dapOptions = DAPRunConfigurationOptions().apply {
            serverId = "rustwhereDap"
            serverName = serverDef.name
            workingDirectory = workDir
            file = resolvedSource
            debugMode = DebugMode.LAUNCH
            debugServerWaitStrategy = DebugServerWaitStrategy.TIMEOUT
            connectTimeout = 0
            launchConfiguration = Gson().toJson(launchPayload)
        }

        val descriptor = RustWhereDebugAdapterDescriptor(
            options = dapOptions,
            environment = environment,
            serverDefinition = serverDef,
            extraEnv = envMap,
            passParentEnvs = passParentEnvs
        )
        val dapState = DAPCommandLineState(descriptor, dapOptions, environment)
        val isDebug = environment.executor.id == DefaultDebugExecutor.EXECUTOR_ID
        val starter = object : XDebugProcessStarter() {
            override fun start(session: XDebugSession): XDebugProcess {
                val execResult = dapState.execute(environment.executor, runner)
                return DAPDebugProcess(dapState, session, execResult, isDebug)
            }
        }
        val contentDescriptor = startXDebugSession(project, environment, starter)
        RustWhereDebugWatchService.getInstance(project).attachEnvironment(contentDescriptor, environment)
        return contentDescriptor
    }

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
        RustWhereDebugWatchService.getInstance(project).suppressWatchBriefly()
        val dapType = ConfigurationType.CONFIGURATION_TYPE_EP.extensionList.find {
            it.id == "DAPConfigurationType" || it.javaClass.name.endsWith("DAPConfigurationType")
        } ?: return false

        val factory = dapType.configurationFactories.firstOrNull() ?: return false
        val runManager = RunManager.getInstance(project)
        val existing = runManager.findConfigurationByName(configName)
        val settings = existing ?: runManager.createConfiguration(configName, factory)
        val cfg = settings.configuration as? DAPRunConfiguration ?: return false

        val launchPayload = buildLaunchPayload(
            workDir = workDir,
            cargoBuildArgs = cargoBuildArgs,
            filterTargetName = filterTargetName,
            programArgs = programArgs,
            envMap = emptyMap()
        )
        cfg.serverId = "rustwhereDap"
        cfg.serverName = "RustWhere DAP (lldb-dap)"
        cfg.workingDirectory = workDir
        cfg.file = sourceFile?.takeIf { File(it).isFile }
            ?: resolveEntrySourceFile(workDir, null, filterTargetName, null)
            ?: "$workDir/Cargo.toml"
        cfg.debugMode = DebugMode.LAUNCH
        cfg.launchConfiguration = Gson().toJson(launchPayload)

        if (existing == null) {
            runManager.addConfiguration(settings)
        }

        val executor = DefaultDebugExecutor.getDebugExecutorInstance()
        ProgramRunnerUtil.executeConfiguration(settings, executor)
        return true
    }

    private fun buildLaunchPayload(
        workDir: String,
        cargoBuildArgs: List<String>,
        filterTargetName: String?,
        programArgs: List<String>,
        envMap: Map<String, String>
    ): Map<String, Any> {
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
            "cwd" to workDir,
            "cargo" to cargoMap
        )
        if (programArgs.isNotEmpty()) {
            launchPayload["args"] = programArgs
        }
        if (envMap.isNotEmpty()) {
            launchPayload["env"] = LinkedHashMap(envMap)
        }
        return launchPayload
    }

    private fun resolveEntrySourceFile(
        workDir: String,
        packageName: String?,
        targetName: String?,
        targetKind: String?
    ): String? {
        val root = File(workDir)
        val candidates = mutableListOf<File>()
        val target = targetName?.takeIf { it.isNotBlank() }
        when (targetKind) {
            "example" -> if (target != null) {
                candidates.add(File(root, "examples/$target.rs"))
                candidates.add(File(root, "examples/$target/main.rs"))
            }
            "test" -> {
                if (target != null) {
                    candidates.add(File(root, "tests/$target.rs"))
                    candidates.add(File(root, "tests/$target/main.rs"))
                }
                candidates.add(File(root, "src/lib.rs"))
                candidates.add(File(root, "src/main.rs"))
            }
            "lib" -> candidates.add(File(root, "src/lib.rs"))
            else -> {
                if (target != null && target != packageName) {
                    candidates.add(File(root, "src/bin/$target.rs"))
                    candidates.add(File(root, "src/bin/$target/main.rs"))
                }
                candidates.add(File(root, "src/main.rs"))
                if (target != null) {
                    candidates.add(File(root, "src/bin/$target.rs"))
                    candidates.add(File(root, "src/bin/$target/main.rs"))
                }
                candidates.add(File(root, "src/lib.rs"))
            }
        }
        return candidates.firstOrNull { it.isFile }?.absolutePath
    }

    @Suppress("DEPRECATION")
    private fun startXDebugSession(
        project: Project,
        environment: ExecutionEnvironment,
        starter: XDebugProcessStarter
    ): RunContentDescriptor {
        val xDebugManager = XDebuggerManager.getInstance(project)
        return try {
            val newSessionBuilderMethod = XDebuggerManager::class.java.getMethod(
                "newSessionBuilder",
                XDebugProcessStarter::class.java
            )
            val builder = newSessionBuilderMethod.invoke(xDebugManager, starter)
            val builderClass = builder.javaClass
            val envMethod = builderClass.getMethod("environment", ExecutionEnvironment::class.java)
            val configuredBuilder = envMethod.invoke(builder, environment)
            val startMethod = builderClass.getMethod("startSession")
            val sessionResult = startMethod.invoke(configuredBuilder)
            if (sessionResult is XDebugSession) {
                sessionResult.runContentDescriptor
            } else {
                val getDescMethod = startMethod.returnType.getMethod("getRunContentDescriptor")
                getDescMethod.invoke(sessionResult) as RunContentDescriptor
            }
        } catch (_: NoSuchMethodException) {
            xDebugManager.startSession(environment, starter).runContentDescriptor
        }
    }
}
