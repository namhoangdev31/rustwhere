package dev.rustwhere.intellij

import com.intellij.execution.ProgramRunnerUtil
import com.intellij.execution.RunManager
import com.intellij.execution.configurations.RunConfiguration
import com.intellij.execution.configurations.RunProfile
import com.intellij.execution.executors.DefaultDebugExecutor
import com.intellij.execution.runners.ExecutionEnvironment
import com.intellij.execution.runners.ExecutionEnvironmentBuilder
import com.intellij.execution.ui.RunContentDescriptor
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.service
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.editor.Document
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileDocumentManagerListener
import com.intellij.openapi.project.Project
import com.intellij.util.Alarm
import com.intellij.xdebugger.XDebugProcess
import com.intellij.xdebugger.XDebugSession
import com.intellij.xdebugger.XDebugSessionListener
import com.intellij.xdebugger.XDebuggerManager
import com.intellij.xdebugger.XDebuggerManagerListener
import com.redhat.devtools.lsp4ij.dap.configurations.DAPRunConfiguration
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

@Service(Service.Level.PROJECT)
class RustWhereDebugWatchService(private val project: Project) : Disposable {
    private data class TrackedDebugSession(
        val session: XDebugSession,
        val runProfile: RunProfile?,
        @Volatile var environment: ExecutionEnvironment? = null,
        val startedAtMs: Long = System.currentTimeMillis(),
        val pendingRestart: AtomicBoolean = AtomicBoolean(false)
    )

    private val log = Logger.getInstance(RustWhereDebugWatchService::class.java)
    private val activeSessions = ConcurrentHashMap<XDebugSession, TrackedDebugSession>()
    private val suppressSaveUntilMs = AtomicLong(0L)
    private val debounceAlarm = Alarm(Alarm.ThreadToUse.POOLED_THREAD, this)

    init {
        val connection = project.messageBus.connect(this)

        connection.subscribe(XDebuggerManager.TOPIC, object : XDebuggerManagerListener {
            override fun processStarted(debugProcess: XDebugProcess) {
                trackIfRustWhere(debugProcess.session, null)
            }
        })

        connection.subscribe(FileDocumentManagerListener.TOPIC, object : FileDocumentManagerListener {
            override fun beforeDocumentSaving(document: Document) {
                if (activeSessions.isEmpty()) return
                if (System.currentTimeMillis() < suppressSaveUntilMs.get()) return
                val vFile = FileDocumentManager.getInstance().getFile(document) ?: return
                if (!vFile.extension.equals("rs", ignoreCase = true)) return
                if (!isUnderProject(vFile.path)) return

                debounceAlarm.cancelAllRequests()
                debounceAlarm.addRequest({
                    ApplicationManager.getApplication().invokeLater {
                        triggerRestartOnSave()
                    }
                }, 250)
            }
        })
    }

    fun suppressWatchBriefly(durationMs: Long = 900L) {
        val target = System.currentTimeMillis() + durationMs
        suppressSaveUntilMs.updateAndGet { cur -> maxOf(cur, target) }
    }

    fun attachEnvironment(descriptor: RunContentDescriptor, environment: ExecutionEnvironment) {
        val session = XDebuggerManager.getInstance(project).debugSessions
            .firstOrNull { it.runContentDescriptor === descriptor } ?: return
        trackIfRustWhere(session, environment)
    }

    private fun trackIfRustWhere(session: XDebugSession, environment: ExecutionEnvironment?) {
        val profile = environment?.runProfile ?: session.runProfile
        if (!isRustWhereDebugProfile(profile)) return

        val existing = activeSessions[session]
        if (existing != null) {
            if (environment != null) {
                existing.environment = environment
            }
            return
        }

        val tracked = TrackedDebugSession(
            session = session,
            runProfile = profile,
            environment = environment
        )
        if (activeSessions.putIfAbsent(session, tracked) != null) {
            if (environment != null) {
                activeSessions[session]?.environment = environment
            }
            return
        }

        session.addSessionListener(object : XDebugSessionListener {
            override fun sessionStopped() {
                activeSessions.remove(session)
                if (tracked.pendingRestart.getAndSet(false) && !project.isDisposed) {
                    ApplicationManager.getApplication().invokeLater {
                        relaunchSession(tracked)
                    }
                }
            }
        }, this)
    }

    private fun triggerRestartOnSave() {
        if (project.isDisposed || activeSessions.isEmpty()) return
        val now = System.currentTimeMillis()
        for (tracked in activeSessions.values.toList()) {
            val session = tracked.session
            if (session.isStopped) {
                activeSessions.remove(session)
                continue
            }
            if (now - tracked.startedAtMs < 600L) {
                continue
            }
            if (!tracked.pendingRestart.compareAndSet(false, true)) {
                continue
            }
            suppressWatchBriefly(900L)
            session.stop()
        }
    }

    private fun relaunchSession(tracked: TrackedDebugSession) {
        if (project.isDisposed) return
        suppressWatchBriefly(900L)
        val executor = DefaultDebugExecutor.getDebugExecutorInstance()
        val profile = tracked.environment?.runProfile ?: tracked.runProfile
        val settings = tracked.environment?.runnerAndConfigurationSettings
            ?: (profile as? RunConfiguration)?.let { RunManager.getInstance(project).findSettings(it) }

        runCatching {
            if (settings != null) {
                ProgramRunnerUtil.executeConfiguration(settings, executor)
            } else if (profile != null) {
                ExecutionEnvironmentBuilder.create(project, executor, profile).buildAndExecute()
            }
        }.onFailure { err ->
            log.warn("Failed to auto-restart RustWhere debug session on save", err)
        }
    }

    private fun isRustWhereDebugProfile(profile: RunProfile?): Boolean {
        if (profile is RustWhereRunConfiguration) return true
        return profile is DAPRunConfiguration && profile.serverId == "rustwhereDap"
    }

    private fun isUnderProject(filePath: String): Boolean {
        val basePath = project.basePath ?: return true
        val normFile = File(filePath).invariantSeparatorsPath
        val normBase = File(basePath).invariantSeparatorsPath.trimEnd('/')
        return normFile == normBase || normFile.startsWith("$normBase/")
    }

    override fun dispose() {
        activeSessions.clear()
        debounceAlarm.cancelAllRequests()
    }

    companion object {
        fun getInstance(project: Project): RustWhereDebugWatchService = project.service()
    }
}
