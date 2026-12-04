package dev.rustwhere.intellij

import com.intellij.execution.ExecutionException
import com.intellij.execution.Executor
import com.intellij.execution.ProgramRunnerUtil
import com.intellij.execution.RunManager
import com.intellij.execution.RunnerAndConfigurationSettings
import com.intellij.execution.actions.ConfigurationContext
import com.intellij.execution.actions.LazyRunConfigurationProducer
import com.intellij.execution.configuration.EnvironmentVariablesComponent
import com.intellij.execution.configuration.EnvironmentVariablesData
import com.intellij.execution.configurations.CommandLineState
import com.intellij.execution.configurations.ConfigurationFactory
import com.intellij.execution.configurations.ConfigurationTypeBase
import com.intellij.execution.configurations.ConfigurationTypeUtil
import com.intellij.execution.configurations.LocatableConfigurationBase
import com.intellij.execution.configurations.LocatableRunConfigurationOptions
import com.intellij.execution.configurations.RunConfiguration
import com.intellij.execution.configurations.RunProfile
import com.intellij.execution.configurations.RunProfileState
import com.intellij.execution.configurations.RunnerSettings
import com.intellij.execution.executors.DefaultDebugExecutor
import com.intellij.execution.executors.DefaultRunExecutor
import com.intellij.execution.lineMarker.RunLineMarkerContributor
import com.intellij.execution.process.OSProcessHandler
import com.intellij.execution.process.ProcessHandler
import com.intellij.execution.process.ProcessTerminatedListener
import com.intellij.execution.runners.AsyncProgramRunner
import com.intellij.execution.runners.DefaultProgramRunner
import com.intellij.execution.runners.ExecutionEnvironment
import com.intellij.execution.ui.RunContentDescriptor
import com.intellij.icons.AllIcons
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.fileChooser.FileChooserDescriptorFactory
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.options.SettingsEditor
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.ComboBox
import com.intellij.openapi.ui.TextFieldWithBrowseButton
import com.intellij.openapi.util.Ref
import com.intellij.psi.PsiElement
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBTextField
import com.intellij.util.execution.ParametersListUtil
import com.intellij.util.ui.FormBuilder
import org.jetbrains.concurrency.AsyncPromise
import org.jetbrains.concurrency.Promise
import java.io.File
import javax.swing.JComponent

class RustWhereConfigurationType : ConfigurationTypeBase(
    "RustWhereCargo",
    "Rust (RustWhere)",
    "Build, run, test, or debug a Cargo target with RustWhere",
    RustFileType.INSTANCE.icon
) {
    init {
        addFactory(RustWhereConfigurationFactory(this))
    }

    companion object {
        fun getInstance(): RustWhereConfigurationType =
            ConfigurationTypeUtil.findConfigurationType(RustWhereConfigurationType::class.java)
    }
}

class RustWhereConfigurationFactory(type: RustWhereConfigurationType) : ConfigurationFactory(type) {
    override fun getId(): String = "RustWhereCargoFactory"

    override fun createTemplateConfiguration(project: Project): RunConfiguration =
        RustWhereRunConfiguration(project, this, "Cargo")

    override fun getOptionsClass(): Class<out LocatableRunConfigurationOptions> =
        RustWhereRunConfigurationOptions::class.java
}

class RustWhereRunConfigurationOptions : LocatableRunConfigurationOptions() {
    var command by string("run")
    var workingDirectory by string("")
    var packageName by string("")
    var targetName by string("")
    var targetKind by string("bin")
    var envMap by map<String, String>()
    var passParentEnvs by property(true)
}

class RustWhereRunConfiguration(
    project: Project,
    factory: ConfigurationFactory,
    name: String
) : LocatableConfigurationBase<RustWhereRunConfigurationOptions>(project, factory, name) {

    public override fun getOptions(): RustWhereRunConfigurationOptions =
        super.getOptions() as RustWhereRunConfigurationOptions

    var command: String
        get() = options.command ?: "run"
        set(value) { options.command = value }

    var workingDirectory: String
        get() = options.workingDirectory?.takeIf { it.isNotBlank() } ?: (project.basePath ?: "")
        set(value) { options.workingDirectory = value }

    var packageName: String
        get() = options.packageName ?: ""
        set(value) { options.packageName = value }

    var targetName: String
        get() = options.targetName ?: ""
        set(value) { options.targetName = value }

    var targetKind: String
        get() = options.targetKind ?: "bin"
        set(value) { options.targetKind = value }

    var envData: EnvironmentVariablesData
        get() = EnvironmentVariablesData.create(options.envMap, options.passParentEnvs)
        set(value) {
            options.envMap = LinkedHashMap(value.envs)
            options.passParentEnvs = value.isPassParentEnvs
        }

    override fun suggestedName(): String? {
        val pkg = packageName.takeIf { it.isNotBlank() }
        val tgt = targetName.takeIf { it.isNotBlank() }
        val sub = ParametersListUtil.parse(command).firstOrNull() ?: "run"
        return when {
            pkg != null && tgt != null && pkg != tgt -> "$sub $pkg ($tgt)"
            tgt != null -> "$sub $tgt"
            pkg != null -> "$sub $pkg"
            else -> "Cargo $sub"
        }
    }

    override fun getConfigurationEditor(): SettingsEditor<out RunConfiguration> =
        RustWhereRunConfigurationEditor(project)

    override fun getState(executor: Executor, environment: ExecutionEnvironment): RunProfileState {
        return object : CommandLineState(environment) {
            override fun startProcess(): ProcessHandler {
                val args = ParametersListUtil.parse(command)
                if (args.isEmpty()) {
                    throw ExecutionException("Cargo command cannot be empty (e.g. `run` or `test`).")
                }
                val workDir = workingDirectory.takeIf { it.isNotBlank() } ?: project.basePath
                val cargoBin = CargoWorkspaceService.resolveCargoExecutable()
                val cmd = RustWhereBinaryResolver.commandLine(cargoBin, args, workDir)
                val env = envData
                if (env.envs.isNotEmpty()) {
                    cmd.withEnvironment(env.envs)
                }
                cmd.withParentEnvironmentType(
                    if (env.isPassParentEnvs) {
                        com.intellij.execution.configurations.GeneralCommandLine.ParentEnvironmentType.CONSOLE
                    } else {
                        com.intellij.execution.configurations.GeneralCommandLine.ParentEnvironmentType.NONE
                    }
                )
                val handler = OSProcessHandler(cmd)
                ProcessTerminatedListener.attach(handler)
                return handler
            }
        }
    }
}

private class RustWhereRunConfigurationEditor(private val project: Project) :
    SettingsEditor<RustWhereRunConfiguration>() {
    private val commandField = JBTextField()
    private val packageField = JBTextField()
    private val targetField = JBTextField()
    private val kindCombo = ComboBox(arrayOf("bin", "lib", "test", "example", "bench"))
    private val workDirField = TextFieldWithBrowseButton().apply {
        addBrowseFolderListener(
            "Select Cargo Working Directory",
            null,
            project,
            FileChooserDescriptorFactory.createSingleFolderDescriptor()
        )
    }
    private val envComponent = EnvironmentVariablesComponent()

    override fun resetEditorFrom(s: RustWhereRunConfiguration) {
        commandField.text = s.command
        packageField.text = s.packageName
        targetField.text = s.targetName
        kindCombo.selectedItem = s.targetKind
        workDirField.text = s.workingDirectory
        envComponent.envData = s.envData
    }

    override fun applyEditorTo(s: RustWhereRunConfiguration) {
        s.command = commandField.text.trim().ifEmpty { "run" }
        s.packageName = packageField.text.trim()
        s.targetName = targetField.text.trim()
        s.targetKind = (kindCombo.selectedItem as? String) ?: "bin"
        s.workingDirectory = workDirField.text.trim()
        s.envData = envComponent.envData
    }

    override fun createEditor(): JComponent = FormBuilder.createFormBuilder()
        .addLabeledComponent("Cargo command:", commandField)
        .addTooltip("Example: run --bin my_app, test --lib, or build --release")
        .addLabeledComponent("Package (-p):", packageField)
        .addLabeledComponent("Target name:", targetField)
        .addLabeledComponent("Target kind:", kindCombo)
        .addLabeledComponent("Working directory:", workDirField)
        .addComponent(envComponent)
        .addComponentFillVertically(JBLabel(""), 0)
        .panel
}

class RustWhereCargoRunRunner : DefaultProgramRunner() {
    override fun getRunnerId(): String = "RustWhereCargoRunRunner"

    override fun canRun(executorId: String, profile: RunProfile): Boolean =
        executorId == DefaultRunExecutor.EXECUTOR_ID && profile is RustWhereRunConfiguration
}

class RustWhereCargoDebugRunner : AsyncProgramRunner<RunnerSettings>() {
    override fun getRunnerId(): String = "RustWhereCargoDebugRunner"

    override fun canRun(executorId: String, profile: RunProfile): Boolean =
        executorId == DefaultDebugExecutor.EXECUTOR_ID &&
            profile is RustWhereRunConfiguration &&
            RustWhereLspBridge.isLsp4ijAvailable()

    override fun execute(environment: ExecutionEnvironment, state: RunProfileState): Promise<RunContentDescriptor?> {
        val promise = AsyncPromise<RunContentDescriptor?>()
        RustWhereDebugWatchService.getInstance(environment.project).suppressWatchBriefly()
        FileDocumentManager.getInstance().saveAllDocuments()
        val cfg = environment.runProfile as? RustWhereRunConfiguration
        if (cfg == null) {
            promise.setError(ExecutionException("Expected a Rust (RustWhere) run configuration."))
            return promise
        }

        val parsed = ParametersListUtil.parse(cfg.command)
        val workDir = cfg.workingDirectory.takeIf { it.isNotBlank() } ?: environment.project.basePath ?: "."
        val isTest = parsed.firstOrNull() == "test"
        val buildArgs = mutableListOf<String>()
        if (isTest) {
            buildArgs.add("test")
            buildArgs.add("--no-run")
        } else {
            buildArgs.add("build")
        }
        for (i in 1 until parsed.size) {
            val tok = parsed[i]
            if (tok == "--") break
            buildArgs.add(tok)
        }
        val programArgs = parsed.indexOf("--").let { idx ->
            if (idx >= 0 && idx + 1 < parsed.size) parsed.subList(idx + 1, parsed.size) else emptyList()
        }
        val filterName = cfg.targetName.takeIf { it.isNotBlank() }
            ?: extractFlagValue(buildArgs, "--bin", "--test", "--example")
        val env = cfg.envData

        try {
            val descriptor = RustWhereLspBridge.startDirectDebugSession(
                environment = environment,
                runner = this,
                workDir = workDir,
                cargoBuildArgs = buildArgs,
                packageName = cfg.packageName.takeIf { it.isNotBlank() },
                filterTargetName = filterName,
                targetKind = cfg.targetKind.takeIf { it.isNotBlank() },
                programArgs = programArgs,
                envMap = env.envs,
                passParentEnvs = env.isPassParentEnvs,
                sourceFile = null
            )
            promise.setResult(descriptor)
        } catch (t: Throwable) {
            promise.setError(t)
        }
        return promise
    }

    private fun extractFlagValue(args: List<String>, vararg flags: String): String? {
        for (i in 0 until args.size - 1) {
            if (args[i] in flags) {
                return args[i + 1]
            }
        }
        return null
    }
}

internal object RustWhereRunConfigHelper {
    fun ensureDefaultConfigurations(project: Project) {
        ApplicationManager.getApplication().executeOnPooledThread {
            val crates = CargoWorkspaceService.loadWorkspaceCrates(project)
            if (crates.isEmpty()) return@executeOnPooledThread
            ApplicationManager.getApplication().invokeLater {
                if (project.isDisposed) return@invokeLater
                val runManager = RunManager.getInstance(project)
                val existingRustConfigs = runManager.getConfigurationsList(RustWhereConfigurationType.getInstance())
                if (existingRustConfigs.isNotEmpty()) return@invokeLater

                val factory = RustWhereConfigurationType.getInstance().configurationFactories.firstOrNull() ?: return@invokeLater
                var firstSettings: RunnerAndConfigurationSettings? = null
                for (crate in crates) {
                    val binTargets = crate.targets.filter { it.isBin }
                    for (bin in binTargets) {
                        val name = if (binTargets.size == 1) crate.name else "${crate.name} (${bin.name})"
                        if (runManager.findConfigurationByName(name) != null) continue
                        val settings = runManager.createConfiguration(name, factory)
                        val cfg = settings.configuration as? RustWhereRunConfiguration ?: continue
                        cfg.command = "run -p ${crate.name} --bin ${bin.name}"
                        cfg.workingDirectory = crate.crateDir
                        cfg.packageName = crate.name
                        cfg.targetName = bin.name
                        cfg.targetKind = "bin"
                        runManager.addConfiguration(settings)
                        if (firstSettings == null) firstSettings = settings
                    }
                }
                if (firstSettings != null && runManager.selectedConfiguration == null) {
                    runManager.selectedConfiguration = firstSettings
                }
            }
        }
    }

    fun executeCargoTarget(
        project: Project,
        crate: CargoCrateInfo,
        target: CargoTargetInfo,
        testOnly: Boolean,
        executor: Executor = DefaultRunExecutor.getRunExecutorInstance()
    ) {
        val runManager = RunManager.getInstance(project)
        val configType = RustWhereConfigurationType.getInstance()
        val factory = configType.configurationFactories.firstOrNull() ?: return
        val desiredKind = if (testOnly) "test" else target.runnableKind

        // Reuse an existing Rust (RustWhere) config for the same crate/target so user env/args persist.
        val existing = runManager.getConfigurationSettingsList(configType).firstOrNull { settings ->
            val cfg = settings.configuration as? RustWhereRunConfiguration ?: return@firstOrNull false
            cfg.packageName == crate.name &&
                cfg.targetName == target.name &&
                cfg.targetKind == desiredKind &&
                cfg.workingDirectory == crate.crateDir
        }

        val name = if (testOnly) {
            "Test ${crate.name} (${target.name})"
        } else {
            val binCount = crate.targets.count { it.isBin }
            if (target.isBin && binCount == 1) crate.name else "${crate.name} (${target.name})"
        }
        val fallbackByName = existing ?: runManager.findConfigurationByName(name)
        val settings = fallbackByName ?: runManager.createConfiguration(name, factory)
        val cfg = settings.configuration as? RustWhereRunConfiguration ?: return

        if (fallbackByName == null) {
            val cmd = when {
                testOnly && target.isTest -> "test -p ${crate.name} --test ${target.name}"
                testOnly && target.isLib -> "test -p ${crate.name} --lib"
                testOnly && target.isBin -> "test -p ${crate.name} --bin ${target.name}"
                testOnly -> "test -p ${crate.name}"
                target.isExample -> "run -p ${crate.name} --example ${target.name}"
                else -> "run -p ${crate.name} --bin ${target.name}"
            }
            cfg.command = cmd
            cfg.workingDirectory = crate.crateDir
            cfg.packageName = crate.name
            cfg.targetName = target.name
            cfg.targetKind = desiredKind
            runManager.addConfiguration(settings)
        }
        runManager.selectedConfiguration = settings
        ProgramRunnerUtil.executeConfiguration(settings, executor)
    }
}

class RustRunLineMarkerContributor : RunLineMarkerContributor() {
    override fun getInfo(element: PsiElement): Info? {
        if (element.firstChild != null) return null
        val file = element.containingFile ?: return null
        if (file.virtualFile?.extension?.lowercase() != "rs") return null
        val text = element.text
        if (text != "fn") return null

        val doc = com.intellij.openapi.fileEditor.FileDocumentManager.getInstance().getDocument(file.virtualFile ?: return null)
            ?: return null
        val offset = element.textOffset
        val lineNum = doc.getLineNumber(offset)
        val lineText = doc.text.substring(doc.getLineStartOffset(lineNum), doc.getLineEndOffset(lineNum)).trim()
        val prevLineText = if (lineNum > 0) {
            doc.text.substring(doc.getLineStartOffset(lineNum - 1), doc.getLineEndOffset(lineNum - 1)).trim()
        } else {
            ""
        }

        val isMain = Regex("""\bfn\s+main\s*\(""").containsMatchIn(lineText)
        val isTest = prevLineText.contains("#[test]") || prevLineText.contains("tokio::test") || prevLineText.contains("async_std::test")
        return if (isMain || isTest) {
            withExecutorActions(AllIcons.RunConfigurations.TestState.Run)
        } else {
            null
        }
    }
}

class RustRunConfigurationProducer : LazyRunConfigurationProducer<RustWhereRunConfiguration>() {
    override fun getConfigurationFactory(): ConfigurationFactory =
        RustWhereConfigurationType.getInstance().configurationFactories.first()

    override fun setupConfigurationFromContext(
        configuration: RustWhereRunConfiguration,
        context: ConfigurationContext,
        sourceElement: Ref<PsiElement>
    ): Boolean {
        val vFile = context.location?.virtualFile ?: return false
        if (vFile.extension?.lowercase() != "rs") return false
        val el = context.psiLocation ?: return false
        val doc = com.intellij.openapi.fileEditor.FileDocumentManager.getInstance().getDocument(vFile) ?: return false
        val lineNum = doc.getLineNumber(el.textOffset)
        val lineText = doc.text.substring(doc.getLineStartOffset(lineNum), doc.getLineEndOffset(lineNum))
        val prevLineText = if (lineNum > 0) {
            doc.text.substring(doc.getLineStartOffset(lineNum - 1), doc.getLineEndOffset(lineNum - 1))
        } else {
            ""
        }
        val fnMatch = Regex("""\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(""").find(lineText) ?: return false
        val fnName = fnMatch.groupValues[1]
        val isTest = prevLineText.contains("#[test]") || prevLineText.contains("tokio::test") || prevLineText.contains("async_std::test")
        if (fnName != "main" && !isTest) return false

        val crateDir = findNearestManifestDir(File(vFile.path).parentFile) ?: return false
        val crateName = readPackageName(File(crateDir, "Cargo.toml")) ?: crateDir.name
        configuration.workingDirectory = crateDir.absolutePath
        configuration.packageName = crateName
        if (isTest) {
            configuration.command = "test -p $crateName $fnName"
            configuration.targetName = fnName
            configuration.targetKind = "test"
            configuration.name = "Test $fnName"
        } else {
            val binName = inferBinName(vFile.path, crateName)
            configuration.command = "run -p $crateName --bin $binName"
            configuration.targetName = binName
            configuration.targetKind = "bin"
            configuration.name = "Run $binName"
        }
        return true
    }

    override fun isConfigurationFromContext(
        configuration: RustWhereRunConfiguration,
        context: ConfigurationContext
    ): Boolean {
        val vFile = context.location?.virtualFile ?: return false
        if (vFile.extension?.lowercase() != "rs") return false
        val el = context.psiLocation ?: return false
        val doc = com.intellij.openapi.fileEditor.FileDocumentManager.getInstance().getDocument(vFile) ?: return false
        val lineNum = doc.getLineNumber(el.textOffset)
        val lineText = doc.text.substring(doc.getLineStartOffset(lineNum), doc.getLineEndOffset(lineNum))
        val fnName = Regex("""\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(""").find(lineText)?.groupValues?.get(1) ?: return false
        val crateDir = findNearestManifestDir(File(vFile.path).parentFile) ?: return false
        if (configuration.workingDirectory != crateDir.absolutePath) return false
        return if (fnName == "main") {
            configuration.command.startsWith("run ")
        } else {
            configuration.command.contains(fnName)
        }
    }

    private fun findNearestManifestDir(start: File?): File? {
        var cur = start
        while (cur != null) {
            if (File(cur, "Cargo.toml").isFile) return cur
            cur = cur.parentFile
        }
        return null
    }

    private fun readPackageName(manifest: File): String? {
        val text = runCatching { manifest.readText() }.getOrNull() ?: return null
        return Regex("""(?m)^name\s*=\s*"([^"]+)"""").find(text)?.groupValues?.get(1)
    }

    private fun inferBinName(filePath: String, crateName: String): String {
        val norm = filePath.replace('\\', '/')
        val idx = norm.indexOf("/src/bin/")
        if (idx >= 0) {
            val after = norm.substring(idx + "/src/bin/".length)
            return after.removeSuffix(".rs").substringBefore('/')
        }
        return crateName
    }
}
