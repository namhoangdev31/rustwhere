package dev.rustwhere.intellij

import com.google.gson.JsonParser
import com.intellij.execution.configurations.PathEnvironmentVariableUtil
import com.intellij.openapi.project.Project
import java.io.File
import java.net.URI
import java.net.URLEncoder
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.charset.StandardCharsets
import java.time.Duration
import java.util.concurrent.TimeUnit

data class CargoTargetInfo(
    val name: String,
    val kinds: List<String>,
    val srcPath: String
) {
    val isBin: Boolean get() = kinds.contains("bin")
    val isExample: Boolean get() = kinds.contains("example")
    val isTest: Boolean get() = kinds.contains("test")
    val isLib: Boolean get() = kinds.contains("lib") || kinds.contains("rlib") || kinds.contains("cdylib")
    val runnableKind: String
        get() = when {
            isBin -> "bin"
            isExample -> "example"
            isTest -> "test"
            isLib -> "lib"
            else -> kinds.firstOrNull() ?: "target"
        }
}

data class CargoDependencyInfo(
    val name: String,
    val req: String,
    val kind: String
)

data class CargoCrateInfo(
    val name: String,
    val version: String,
    val manifestPath: String,
    val crateDir: String,
    val targets: List<CargoTargetInfo>,
    val dependencies: List<CargoDependencyInfo>,
    val features: Map<String, List<String>>
)

data class CratesIoSearchItem(
    val name: String,
    val newestVersion: String,
    val description: String,
    val downloads: Long
)

data class CratesIoDetails(
    val name: String,
    val versions: List<String>,
    val versionFeatures: Map<String, List<String>>
)

data class DoctorCheckItem(
    val name: String,
    val status: String,
    val detail: String,
    val hint: String?
)

internal object CargoWorkspaceService {
    private val httpClient: HttpClient by lazy {
        HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(10))
            .followRedirects(HttpClient.Redirect.NORMAL)
            .build()
    }

    fun isAndroidNativeProject(baseDir: File): Boolean {
        if (File(baseDir, "AndroidManifest.xml").isFile) return true
        val androidFiles = listOf(
            File(baseDir, "app/src/main/AndroidManifest.xml"),
            File(baseDir, "build.gradle"),
            File(baseDir, "build.gradle.kts"),
            File(baseDir, "settings.gradle"),
            File(baseDir, "settings.gradle.kts")
        )
        return androidFiles.any { it.isFile }
    }

    fun discoverManifestPaths(project: Project): List<String> {
        val basePath = project.basePath ?: return emptyList()
        val root = File(basePath)
        val rootManifest = File(root, "Cargo.toml")
        if (rootManifest.isFile) {
            val text = runCatching { rootManifest.readText() }.getOrDefault("")
            if (text.contains("[workspace]")) {
                return listOf(rootManifest.absolutePath)
            }
        }
        val nested = mutableListOf<String>()
        collectManifestsDepth(root, 0, 2, nested)
        if (rootManifest.isFile) {
            if (nested.isEmpty()) {
                return listOf(rootManifest.absolutePath)
            }
            nested.add(rootManifest.absolutePath)
        }
        return nested.distinct().sorted()
    }

    private fun collectManifestsDepth(dir: File, depth: Int, maxDepth: Int, out: MutableList<String>) {
        if (depth > maxDepth) return
        val children = dir.listFiles() ?: return
        for (child in children) {
            if (!child.isDirectory) continue
            val name = child.name
            if (name == "target" || name == "node_modules" || name.startsWith(".")) continue
            val manifest = File(child, "Cargo.toml")
            if (manifest.isFile) {
                out.add(manifest.absolutePath)
            } else {
                collectManifestsDepth(child, depth + 1, maxDepth, out)
            }
        }
    }

    fun loadWorkspaceCrates(project: Project): List<CargoCrateInfo> {
        val manifests = discoverManifestPaths(project)
        if (manifests.isEmpty()) return emptyList()

        val cargoBin = resolveCargoExecutable()
        val results = mutableListOf<CargoCrateInfo>()
        val seenIds = mutableSetOf<String>()

        for (manifestPath in manifests) {
            val crateDir = File(manifestPath).parentFile?.absolutePath ?: project.basePath
            val cmd = RustWhereBinaryResolver.commandLine(
                cargoBin,
                listOf("metadata", "--manifest-path", manifestPath, "--no-deps", "--format-version", "1"),
                crateDir
            )
            try {
                val process = cmd.createProcess()
                val finished = process.waitFor(20, TimeUnit.SECONDS)
                if (!finished) {
                    process.destroyForcibly()
                    continue
                }
                if (process.exitValue() != 0) continue
                val jsonStr = process.inputStream.bufferedReader().readText()
                val parsed = JsonParser.parseString(jsonStr).asJsonObject
                val packages = parsed.getAsJsonArray("packages") ?: continue
                for (pkgEl in packages) {
                    val pkg = pkgEl.asJsonObject
                    val pkgManifest = pkg.get("manifest_path")?.asString ?: continue
                    val pkgId = pkg.get("id")?.asString ?: pkgManifest
                    if (!seenIds.add(pkgId)) continue

                    val name = pkg.get("name")?.asString ?: "unknown"
                    val version = pkg.get("version")?.asString ?: "0.0.0"

                    val targets = mutableListOf<CargoTargetInfo>()
                    pkg.getAsJsonArray("targets")?.forEach { tEl ->
                        val tObj = tEl.asJsonObject
                        val tName = tObj.get("name")?.asString ?: return@forEach
                        val kinds = tObj.getAsJsonArray("kind")?.map { it.asString } ?: emptyList()
                        val srcPath = tObj.get("src_path")?.asString ?: ""
                        targets.add(CargoTargetInfo(tName, kinds, srcPath))
                    }

                    val deps = mutableListOf<CargoDependencyInfo>()
                    pkg.getAsJsonArray("dependencies")?.forEach { dEl ->
                        val dObj = dEl.asJsonObject
                        val dName = dObj.get("name")?.asString ?: return@forEach
                        val req = dObj.get("req")?.asString ?: "*"
                        val kind = if (dObj.has("kind") && !dObj.get("kind").isJsonNull) {
                            dObj.get("kind").asString
                        } else {
                            "normal"
                        }
                        deps.add(CargoDependencyInfo(dName, req, kind))
                    }

                    val features = linkedMapOf<String, List<String>>()
                    pkg.getAsJsonObject("features")?.entrySet()?.forEach { (k, v) ->
                        val items = if (v.isJsonArray) v.asJsonArray.map { it.asString } else emptyList()
                        features[k] = items
                    }

                    results.add(
                        CargoCrateInfo(
                            name = name,
                            version = version,
                            manifestPath = pkgManifest,
                            crateDir = File(pkgManifest).parentFile?.absolutePath ?: crateDir.orEmpty(),
                            targets = targets,
                            dependencies = deps,
                            features = features
                        )
                    )
                }
            } catch (_: Throwable) {
                // Skip unreadable manifest silently; Doctor shows toolchain details.
            }
        }
        return results.sortedBy { it.name.lowercase() }
    }

    fun runDoctorJson(workDir: String?): List<DoctorCheckItem> {
        val cmd = RustWhereBinaryResolver.commandLine("rustwhere", listOf("doctor", "--json"), workDir)
        val process = cmd.createProcess()
        if (!process.waitFor(20, TimeUnit.SECONDS)) {
            process.destroyForcibly()
            return listOf(DoctorCheckItem("rustwhere", "Warn", "Timed out running rustwhere doctor", null))
        }
        val stdout = process.inputStream.bufferedReader().readText()
        val obj = JsonParser.parseString(stdout).asJsonObject
        val checks = obj.getAsJsonArray("checks") ?: return emptyList()
        return checks.map { el ->
            val o = el.asJsonObject
            DoctorCheckItem(
                name = o.get("name")?.asString ?: "",
                status = o.get("status")?.asString ?: "Warn",
                detail = o.get("detail")?.asString ?: "",
                hint = o.get("hint")?.takeIf { !it.isJsonNull }?.asString
            )
        }
    }

    fun searchCrates(query: String): List<CratesIoSearchItem> {
        val trimmed = query.trim()
        if (trimmed.isEmpty()) return emptyList()
        val encoded = URLEncoder.encode(trimmed, StandardCharsets.UTF_8)
        val url = "https://crates.io/api/v1/crates?q=$encoded&per_page=15"
        val req = HttpRequest.newBuilder(URI.create(url))
            .timeout(Duration.ofSeconds(10))
            .header("User-Agent", "rustwhere-intellij/0.1.0 (https://github.com/rustwhere/rustwhere)")
            .GET()
            .build()
        val resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString())
        if (resp.statusCode() !in 200..299) {
            throw IllegalStateException("crates.io returned HTTP ${resp.statusCode()}")
        }
        val root = JsonParser.parseString(resp.body()).asJsonObject
        val arr = root.getAsJsonArray("crates") ?: return emptyList()
        return arr.map { el ->
            val o = el.asJsonObject
            CratesIoSearchItem(
                name = o.get("name")?.asString ?: "",
                newestVersion = o.get("newest_version")?.asString
                    ?: o.get("max_version")?.asString
                    ?: "",
                description = o.get("description")?.takeIf { !it.isJsonNull }?.asString?.trim() ?: "",
                downloads = o.get("downloads")?.takeIf { !it.isJsonNull }?.asLong ?: 0L
            )
        }
    }

    fun fetchCrateDetails(crateName: String): CratesIoDetails {
        val encoded = URLEncoder.encode(crateName.trim(), StandardCharsets.UTF_8)
        val url = "https://crates.io/api/v1/crates/$encoded"
        val req = HttpRequest.newBuilder(URI.create(url))
            .timeout(Duration.ofSeconds(10))
            .header("User-Agent", "rustwhere-intellij/0.1.0 (https://github.com/rustwhere/rustwhere)")
            .GET()
            .build()
        val resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString())
        if (resp.statusCode() !in 200..299) {
            throw IllegalStateException("crates.io returned HTTP ${resp.statusCode()}")
        }
        val root = JsonParser.parseString(resp.body()).asJsonObject
        val versionsArr = root.getAsJsonArray("versions") ?: return CratesIoDetails(crateName, emptyList(), emptyMap())
        val versions = mutableListOf<String>()
        val featureMap = linkedMapOf<String, List<String>>()
        for (el in versionsArr) {
            val v = el.asJsonObject
            val yanked = v.get("yanked")?.takeIf { !it.isJsonNull }?.asBoolean ?: false
            if (yanked) continue
            val num = v.get("num")?.asString ?: continue
            versions.add(num)
            val featsObj = v.getAsJsonObject("features")
            val feats = featsObj?.keySet()?.filter { it != "default" }?.sorted() ?: emptyList()
            featureMap[num] = feats
            if (versions.size >= 15) break
        }
        return CratesIoDetails(crateName, versions, featureMap)
    }

    fun resolveCargoExecutable(): String {
        PathEnvironmentVariableUtil.findInPath("cargo")?.let { return it.absolutePath }
        val home = System.getProperty("user.home")
        val exe = if (System.getProperty("os.name").lowercase().contains("win")) "cargo.exe" else "cargo"
        val candidate = File("$home/.cargo/bin/$exe")
        return if (candidate.isFile && candidate.canExecute()) candidate.absolutePath else "cargo"
    }
}
