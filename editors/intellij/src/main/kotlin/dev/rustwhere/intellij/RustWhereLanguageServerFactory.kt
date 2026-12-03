package dev.rustwhere.intellij

import com.intellij.openapi.project.Project
import com.redhat.devtools.lsp4ij.LanguageServerFactory
import com.redhat.devtools.lsp4ij.server.OSProcessStreamConnectionProvider
import com.redhat.devtools.lsp4ij.server.StreamConnectionProvider

class RustWhereLanguageServerFactory : LanguageServerFactory {
    override fun createConnectionProvider(project: Project): StreamConnectionProvider {
        val args = mutableListOf("lsp")
        project.basePath?.let { basePath ->
            args.add("--workspace")
            args.add(basePath)
        }
        val settings = RustWhereSettings.getInstance(project).state
        if (settings.allFeatures) {
            args.add("--all-features")
        }
        for (feature in settings.cargoFeatures) {
            if (feature.isNotBlank()) {
                args.add("--cargo-feature")
                args.add(feature.trim())
            }
        }
        val cmd = RustWhereBinaryResolver.commandLine("rustwhere", args, project.basePath)
        return OSProcessStreamConnectionProvider(cmd)
    }
}
