package dev.rustwhere.intellij

import com.intellij.execution.process.OSProcessHandler
import com.intellij.execution.process.ProcessAdapter
import com.intellij.execution.process.ProcessEvent
import com.intellij.notification.NotificationAction
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity
import com.intellij.openapi.util.Key
import com.intellij.openapi.wm.ToolWindowManager
import java.io.File

class RustWhereStartupActivity : ProjectActivity {
    override suspend fun execute(project: Project) {
        val basePath = project.basePath ?: return
        val baseDir = File(basePath)
        if (!hasCargoManifest(baseDir, 0, 2)) {
            return
        }

        // Ensure bundled rustwhere binary is available on first run (zero-setup).
        RustWhereBinaryResolver.resolveExecutable("rustwhere")

        // Enable automatic debug watch-on-save for RustWhere debug sessions.
        RustWhereDebugWatchService.getInstance(project)

        // Auto-populate native Run/Debug Configurations for Cargo [bin] targets.
        RustWhereRunConfigHelper.ensureDefaultConfigurations(project)

        // Check if rust-analyzer is missing; offer 1-click rustup install.
        val raPath = RustWhereBinaryResolver.resolveExecutable("rust-analyzer")
        val raExists = File(raPath).let { it.isFile && it.canExecute() }
        if (!raExists) {
            val notif = NotificationGroupManager.getInstance()
                .getNotificationGroup("RustWhere")
                ?.createNotification(
                    "RustWhere: rust-analyzer missing",
                    "Install rust-analyzer via rustup to enable Rust autocomplete, types, and diagnostics.",
                    NotificationType.WARNING
                )
            notif?.addAction(NotificationAction.createSimpleExpiring("Install rust-analyzer") {
                val cmd = RustWhereBinaryResolver.commandLine(
                    "rustup",
                    listOf("component", "add", "rust-analyzer"),
                    basePath
                )
                val out = StringBuilder()
                val handler = OSProcessHandler(cmd)
                handler.addProcessListener(object : ProcessAdapter() {
                    override fun onTextAvailable(event: ProcessEvent, outputType: Key<*>) {
                        out.append(event.text)
                    }

                    override fun processTerminated(event: ProcessEvent) {
                        val ok = event.exitCode == 0
                        NotificationGroupManager.getInstance()
                            .getNotificationGroup("RustWhere")
                            ?.createNotification(
                                if (ok) "RustWhere: rust-analyzer installed" else "RustWhere: rustup failed",
                                out.toString().trim().ifEmpty { "Exit ${event.exitCode}" },
                                if (ok) NotificationType.INFORMATION else NotificationType.WARNING
                            )
                            ?.notify(project)
                    }
                })
                handler.startNotify()
            })
            notif?.addAction(NotificationAction.createSimpleExpiring("Open RustWhere Panel") {
                ToolWindowManager.getInstance(project).getToolWindow("RustWhere")?.show()
            })
            notif?.notify(project)
        }
    }

    private fun hasCargoManifest(dir: File, depth: Int, maxDepth: Int): Boolean {
        if (File(dir, "Cargo.toml").isFile) return true
        if (depth >= maxDepth) return false
        val children = dir.listFiles() ?: return false
        for (child in children) {
            if (!child.isDirectory) continue
            val n = child.name
            if (n.startsWith(".") || n == "target" || n == "node_modules") continue
            if (hasCargoManifest(child, depth + 1, maxDepth)) return true
        }
        return false
    }
}
