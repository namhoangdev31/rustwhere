plugins {
    id("java")
    id("org.jetbrains.kotlin.jvm") version "2.0.21"
    id("org.jetbrains.intellij.platform") version "2.2.1"
}

group = "dev.rustwhere"
version = "0.1.0"

repositories {
    mavenCentral()
    intellijPlatform {
        defaultRepositories()
    }
}

dependencies {
    intellijPlatform {
        intellijIdeaCommunity("2024.2.4")
        plugin("com.redhat.devtools.lsp4ij:0.30.2")
    }
}

kotlin {
    jvmToolchain(21)
}

tasks.processResources {
    val bundledBinDir = file("../vscode/bin")
    if (bundledBinDir.exists()) {
        from(bundledBinDir) {
            into("bin")
        }
    }
}

intellijPlatform {
    pluginConfiguration {
        id = "dev.rustwhere.namhoang31"
        name = "RustWhere"
        version = project.version.toString()
        ideaVersion {
            sinceBuild = "242"
            untilBuild = "299.*"
        }
    }

    publishing {
        token = providers.environmentVariable("JETBRAINS_PUBLISH_TOKEN")
    }
}
