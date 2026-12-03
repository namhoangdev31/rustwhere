package dev.rustwhere.intellij

import com.intellij.execution.process.OSProcessHandler
import com.intellij.execution.process.ProcessAdapter
import com.intellij.execution.process.ProcessEvent
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Key
import com.intellij.openapi.wm.ToolWindowManager

abstract class BaseRustWhereCommandAction : AnAction() {
    protected fun runCliInBackground(
        project: Project?,
        title: String,
        args: List<String>,
        workDir: String?
    ) {
        val cmd = RustWhereBinaryResolver.commandLine("rustwhere", args, workDir)
        val output = StringBuilder()
        try {
            val handler = OSProcessHandler(cmd)
            handler.addProcessListener(object : ProcessAdapter() {
                override fun onTextAvailable(event: ProcessEvent, outputType: Key<*>) {
                    output.append(event.text)
                }

                override fun processTerminated(event: ProcessEvent) {
                    val type = if (event.exitCode == 0) NotificationType.INFORMATION else NotificationType.WARNING
                    NotificationGroupManager.getInstance()
                        .getNotificationGroup("RustWhere")
                        ?.createNotification(
                            title,
                            output.toString().trim().ifEmpty { "Exit ${event.exitCode}" },
                            type
                        )
                        ?.notify(project)
                }
            })
            handler.startNotify()
        } catch (t: Throwable) {
            NotificationGroupManager.getInstance()
                .getNotificationGroup("RustWhere")
                ?.createNotification(title, t.message ?: "Failed to run rustwhere", NotificationType.ERROR)
                ?.notify(project)
        }
    }
}

class RustWhereDoctorAction : BaseRustWhereCommandAction() {
    override fun actionPerformed(e: AnActionEvent) {
        runCliInBackground(e.project, "RustWhere Doctor", listOf("doctor"), e.project?.basePath)
    }
}

class RustWhereAndroidBuildAction : BaseRustWhereCommandAction() {
    override fun actionPerformed(e: AnActionEvent) {
        val basePath = e.project?.basePath ?: return
        runCliInBackground(
            e.project,
            "RustWhere Android Build",
            listOf("android", "build", "--workspace", basePath, "--abi", "arm64-v8a"),
            basePath
        )
    }
}

class RustWhereOpenToolWindowAction : AnAction() {
    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        ApplicationManager.getApplication().invokeLater {
            ToolWindowManager.getInstance(project).getToolWindow("RustWhere")?.show()
        }
    }
}
