package dev.rustwhere.intellij

import com.intellij.execution.process.OSProcessHandler
import com.intellij.execution.process.ProcessAdapter
import com.intellij.execution.process.ProcessEvent
import com.intellij.icons.AllIcons
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.ComboBox
import com.intellij.openapi.util.Key
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.ui.JBColor
import com.intellij.ui.JBSplitter
import com.intellij.ui.TitledSeparator
import com.intellij.ui.components.JBCheckBox
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBPanel
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.components.JBTabbedPane
import com.intellij.ui.components.JBTextArea
import com.intellij.ui.components.JBTextField
import com.intellij.ui.content.ContentFactory
import com.intellij.util.ui.JBUI
import com.intellij.util.ui.UIUtil
import java.awt.BorderLayout
import java.awt.Color
import java.awt.Component
import java.awt.Container
import java.awt.Dimension
import java.awt.FlowLayout
import java.awt.Font
import java.awt.GridBagConstraints
import java.awt.GridBagLayout
import java.awt.GridLayout
import java.awt.Insets
import java.awt.Rectangle
import java.awt.datatransfer.StringSelection
import java.io.File
import javax.swing.Box
import javax.swing.BoxLayout
import javax.swing.Icon
import javax.swing.JButton
import javax.swing.JComponent
import javax.swing.JPanel
import javax.swing.ScrollPaneConstants
import javax.swing.Scrollable
import javax.swing.SwingConstants

class RustWhereToolWindowFactory : ToolWindowFactory, DumbAware {
    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val panel = RustWhereToolWindowPanel(project)
        val content = ContentFactory.getInstance().createContent(panel, "", false)
        toolWindow.contentManager.addContent(content)
    }
}

/**
 * Vertically stacked panel that locks its width to the JScrollPane viewport so cards,
 * wrapped toolbars, and HTML labels never overflow or center-align unexpectedly.
 */
private class VerticalScrollPanel : JPanel(GridBagLayout()), Scrollable {
    private var rowIndex = 0

    init {
        isOpaque = false
        border = JBUI.Borders.empty(8, 10, 12, 10)
    }

    fun clearRows() {
        removeAll()
        rowIndex = 0
    }

    fun addRow(component: JComponent, bottomGap: Int = 6) {
        val gbc = GridBagConstraints().apply {
            gridx = 0
            gridy = rowIndex++
            weightx = 1.0
            weighty = 0.0
            fill = GridBagConstraints.HORIZONTAL
            anchor = GridBagConstraints.NORTHWEST
            insets = JBUI.insets(0, 0, bottomGap, 0)
        }
        add(component, gbc)
    }

    fun finishVerticalGlue() {
        val gbc = GridBagConstraints().apply {
            gridx = 0
            gridy = rowIndex++
            weightx = 1.0
            weighty = 1.0
            fill = GridBagConstraints.BOTH
        }
        add(Box.createGlue(), gbc)
    }

    override fun getPreferredScrollableViewportSize(): Dimension = preferredSize
    override fun getScrollableUnitIncrement(visibleRect: Rectangle, orientation: Int, direction: Int): Int = 24
    override fun getScrollableBlockIncrement(visibleRect: Rectangle, orientation: Int, direction: Int): Int = 120
    override fun getScrollableTracksViewportWidth(): Boolean = true
    override fun getScrollableTracksViewportHeight(): Boolean = false
}

private class WrapFlowLayout(hgap: Int = 6, vgap: Int = 6) : FlowLayout(LEFT, hgap, vgap) {
    override fun preferredLayoutSize(target: Container): Dimension = computeSize(target, true)
    override fun minimumLayoutSize(target: Container): Dimension = computeSize(target, false)

    private fun computeSize(target: Container, preferred: Boolean): Dimension {
        synchronized(target.treeLock) {
            var width = target.width
            if (width <= 0) {
                width = target.parent?.width?.takeIf { it > 0 } ?: 320
            }
            val insets: Insets = target.insets
            val maxW = (width - insets.left - insets.right - hgap).coerceAtLeast(160)
            var rowW = 0
            var rowH = 0
            var totalW = 0
            var totalH = insets.top + insets.bottom
            for (i in 0 until target.componentCount) {
                val c = target.getComponent(i)
                if (!c.isVisible) continue
                val d = if (preferred) c.preferredSize else c.minimumSize
                if (rowW > 0 && rowW + hgap + d.width > maxW) {
                    totalW = maxOf(totalW, rowW)
                    totalH += rowH + vgap
                    rowW = d.width
                    rowH = d.height
                } else {
                    rowW = if (rowW == 0) d.width else rowW + hgap + d.width
                    rowH = maxOf(rowH, d.height)
                }
            }
            totalW = maxOf(totalW, rowW) + insets.left + insets.right
            totalH += rowH + vgap
            return Dimension(totalW, totalH)
        }
    }
}

private class RustWhereToolWindowPanel(private val project: Project) : JBPanel<RustWhereToolWindowPanel>(BorderLayout()) {
    private val abiTargets = linkedMapOf(
        "arm64-v8a" to "aarch64-linux-android",
        "armeabi-v7a" to "armv7-linux-androideabi",
        "x86_64" to "x86_64-linux-android",
        "x86" to "i686-linux-android"
    )

    private val cardBg = JBColor(Color(0xF6F7F9), Color(0x2B2D30))
    private val cardBorderColor = JBColor(Color(0xDFE1E5), Color(0x393B40))
    private val subtleText = JBColor(Color(0x6C707E), Color(0x8C909C))

    private val statusLabel = JBLabel("Scanning Cargo crates...")
    private val consoleToggleBtn = slimButton("Console", AllIcons.Debugger.Console).apply {
        toolTipText = "Show or hide command output console"
    }
    private val refreshAllBtn = slimButton("Refresh", AllIcons.Actions.Refresh)

    // Run tab containers
    private val runContent = VerticalScrollPanel()

    // Workspace tab containers & controls
    private val workspaceContent = VerticalScrollPanel()
    private val crateSelector = ComboBox<String>()
    private val allFeaturesCheck = JBCheckBox("All features (--all-features)")
    private val crateFeaturesWrap = JPanel(WrapFlowLayout(8, 4)).apply { isOpaque = false }
    private val crateSearchField = JBTextField().apply {
        emptyText.text = "Search crates.io (e.g. serde, tokio, reqwest)"
    }
    private val cratesResultsHolder = JPanel().apply {
        layout = BoxLayout(this, BoxLayout.Y_AXIS)
        isOpaque = false
    }
    private val depsHolder = JPanel().apply {
        layout = BoxLayout(this, BoxLayout.Y_AXIS)
        isOpaque = false
    }
    private var showDepsExpanded = true

    // Tools tab containers
    private val toolsContent = VerticalScrollPanel()
    private val doctorHolder = JPanel().apply {
        layout = BoxLayout(this, BoxLayout.Y_AXIS)
        isOpaque = false
    }
    private val abiCombo = ComboBox(abiTargets.keys.toTypedArray()).apply {
        selectedItem = RustWhereSettings.getInstance(project).state.selectedAbi
    }

    // Bottom collapsible output console (collapsed cleanly by default)
    private val outputArea = JBTextArea().apply {
        isEditable = false
        lineWrap = true
        wrapStyleWord = false
        font = Font(Font.MONOSPACED, Font.PLAIN, 11)
        border = JBUI.Borders.empty(6)
    }

    private val consoleContainer = JBPanel<JBPanel<*>>(BorderLayout()).apply {
        border = JBUI.Borders.customLine(cardBorderColor, 1, 0, 0, 0)
        val header = JBPanel<JBPanel<*>>(BorderLayout()).apply {
            background = cardBg
            border = JBUI.Borders.empty(3, 8)
            add(JBLabel("Output Console").apply { font = font.deriveFont(Font.BOLD, 11f) }, BorderLayout.WEST)
            val rightBtns = JPanel(FlowLayout(FlowLayout.RIGHT, 4, 0)).apply {
                isOpaque = false
                add(slimButton("Clear", null) { outputArea.text = "" })
                add(slimButton("Hide", null) { setConsoleVisible(false) })
            }
            add(rightBtns, BorderLayout.EAST)
        }
        add(header, BorderLayout.NORTH)
        add(JBScrollPane(outputArea), BorderLayout.CENTER)
    }

    private val mainSplitter = JBSplitter(true, 0.72f).apply {
        dividerWidth = 4
    }

    private var crates: List<CargoCrateInfo> = emptyList()
    private var suppressCrateSelection = false
    @Volatile
    private var lastDetectedSymbolDir: String? = null

    init {
        background = UIUtil.getPanelBackground()

        val topHeader = JBPanel<JBPanel<*>>(BorderLayout(6, 0)).apply {
            border = JBUI.Borders.compound(
                JBUI.Borders.customLine(cardBorderColor, 0, 0, 1, 0),
                JBUI.Borders.empty(6, 10)
            )
            add(statusLabel.apply {
                font = font.deriveFont(Font.PLAIN, 11f)
                foreground = subtleText
            }, BorderLayout.CENTER)
            val actions = JPanel(FlowLayout(FlowLayout.RIGHT, 4, 0)).apply {
                isOpaque = false
                refreshAllBtn.addActionListener { reloadWorkspaceAsync() }
                consoleToggleBtn.addActionListener { setConsoleVisible(mainSplitter.secondComponent == null) }
                add(refreshAllBtn)
                add(consoleToggleBtn)
            }
            add(actions, BorderLayout.EAST)
        }

        val tabs = JBTabbedPane().apply {
            addTab("Run", wrapScroll(buildRunTab()))
            addTab("Workspace", wrapScroll(buildWorkspaceTab()))
            addTab("Tools", wrapScroll(buildToolsTab()))
        }

        mainSplitter.firstComponent = tabs
        mainSplitter.secondComponent = null

        add(topHeader, BorderLayout.NORTH)
        add(mainSplitter, BorderLayout.CENTER)

        reloadWorkspaceAsync()
        runDoctorCardsAsync()
    }

    private fun wrapScroll(panel: VerticalScrollPanel): JBScrollPane = JBScrollPane(panel).apply {
        border = JBUI.Borders.empty()
        horizontalScrollBarPolicy = ScrollPaneConstants.HORIZONTAL_SCROLLBAR_NEVER
        verticalScrollBar.unitIncrement = 16
    }

    private fun setConsoleVisible(visible: Boolean) {
        if (visible && mainSplitter.secondComponent == null) {
            mainSplitter.secondComponent = consoleContainer
            mainSplitter.proportion = 0.70f
        } else if (!visible && mainSplitter.secondComponent != null) {
            mainSplitter.secondComponent = null
        }
        revalidate()
        repaint()
    }

    private fun buildRunTab(): VerticalScrollPanel {
        runContent.clearRows()

        // Compact 2x2 quick actions grid — guaranteed zero horizontal clipping
        val actionsGrid = JPanel(GridLayout(2, 2, 6, 6)).apply {
            isOpaque = false
            add(slimButton("Check Workspace", AllIcons.Actions.Compile) {
                val base = project.basePath ?: return@slimButton
                runCommand("cargo check", CargoWorkspaceService.resolveCargoExecutable(), listOf("check"), base)
            })
            add(slimButton("Test All", AllIcons.RunConfigurations.TestState.Run_run) {
                val base = project.basePath ?: return@slimButton
                runCommand("cargo test", CargoWorkspaceService.resolveCargoExecutable(), listOf("test"), base)
            })
            add(slimButton("Restart LSP", AllIcons.Actions.Restart) {
                val ok = RustWhereLspBridge.restartLspServer(project)
                appendOutput(if (ok) "[lsp] Restarted rustwhereLsp.\n" else "[lsp] LSP4IJ not available.\n")
            })
            add(slimButton("Expand Macro", AllIcons.Actions.Preview) {
                expandMacroAtCursor()
            })
        }
        runContent.addRow(actionsGrid, 8)
        runContent.addRow(TitledSeparator("Cargo Targets"), 6)
        renderRunTargetCards()
        return runContent
    }

    private fun buildWorkspaceTab(): VerticalScrollPanel {
        workspaceContent.clearRows()

        // 1. Crate picker card
        val cratePickerRow = JPanel(BorderLayout(6, 0)).apply {
            isOpaque = false
            add(JBLabel("Crate:").apply { font = font.deriveFont(Font.BOLD, 12f) }, BorderLayout.WEST)
            crateSelector.addActionListener {
                if (!suppressCrateSelection) renderSelectedCrateDetails()
            }
            add(crateSelector, BorderLayout.CENTER)
            add(slimButton("Cargo.toml", AllIcons.FileTypes.Config) {
                selectedCrate()?.let { openFileInEditor(it.manifestPath, 1) }
            }, BorderLayout.EAST)
        }
        workspaceContent.addRow(makeCard(cratePickerRow), 8)

        // 2. Cargo Features card
        workspaceContent.addRow(TitledSeparator("Cargo Features"), 4)
        val featuresInner = JPanel(BorderLayout(0, 4)).apply {
            isOpaque = false
            val topBar = JPanel(BorderLayout(6, 0)).apply {
                isOpaque = false
                allFeaturesCheck.isSelected = RustWhereSettings.getInstance(project).state.allFeatures
                add(allFeaturesCheck, BorderLayout.CENTER)
                add(slimButton("Apply LSP", AllIcons.Actions.Checked) { applyFeatureSettings() }, BorderLayout.EAST)
            }
            add(topBar, BorderLayout.NORTH)
            add(crateFeaturesWrap, BorderLayout.CENTER)
        }
        workspaceContent.addRow(makeCard(featuresInner), 8)

        // 3. crates.io Search & Add card (always accessible near top!)
        workspaceContent.addRow(TitledSeparator("crates.io Packages"), 4)
        val searchBox = JPanel(BorderLayout(6, 6)).apply {
            isOpaque = false
            val bar = JPanel(BorderLayout(6, 0)).apply {
                isOpaque = false
                crateSearchField.addActionListener { searchCratesAsync() }
                add(crateSearchField, BorderLayout.CENTER)
                add(slimButton("Search", AllIcons.Actions.Search) { searchCratesAsync() }, BorderLayout.EAST)
            }
            add(bar, BorderLayout.NORTH)
            add(cratesResultsHolder, BorderLayout.CENTER)
        }
        workspaceContent.addRow(makeCard(searchBox), 8)

        // 4. Dependencies list (collapsible)
        val depsHeader = JPanel(BorderLayout(6, 0)).apply {
            isOpaque = false
            val titleBtn = JButton(if (showDepsExpanded) "Dependencies (hide)" else "Dependencies (show)").apply {
                isBorderPainted = false
                isContentAreaFilled = false
                horizontalAlignment = SwingConstants.LEFT
                font = font.deriveFont(Font.BOLD, 12f)
                margin = JBUI.emptyInsets()
                addActionListener {
                    showDepsExpanded = !showDepsExpanded
                    depsHolder.isVisible = showDepsExpanded
                    text = if (showDepsExpanded) "Dependencies (hide)" else "Dependencies (show)"
                    workspaceContent.revalidate()
                }
            }
            add(titleBtn, BorderLayout.WEST)
            add(slimButton("Update All", AllIcons.Actions.Refresh) {
                val crate = selectedCrate() ?: return@slimButton
                runCommand(
                    "cargo update",
                    CargoWorkspaceService.resolveCargoExecutable(),
                    listOf("update", "--manifest-path", crate.manifestPath),
                    crate.crateDir
                ) { reloadWorkspaceAsync() }
            }, BorderLayout.EAST)
        }
        workspaceContent.addRow(depsHeader, 4)
        workspaceContent.addRow(depsHolder, 6)
        workspaceContent.finishVerticalGlue()
        return workspaceContent
    }

    private fun buildToolsTab(): VerticalScrollPanel {
        toolsContent.clearRows()

        // 1. Doctor Header & Cards
        val docTop = JPanel(BorderLayout(6, 0)).apply {
            isOpaque = false
            add(TitledSeparator("Toolchain Health"), BorderLayout.CENTER)
            add(slimButton("Re-check", AllIcons.Actions.Refresh) { runDoctorCardsAsync() }, BorderLayout.EAST)
        }
        toolsContent.addRow(docTop, 4)
        toolsContent.addRow(doctorHolder, 10)

        // 2. Android NDK & JNI section
        val baseDir = project.basePath?.let(::File)
        val isAndroid = baseDir != null && CargoWorkspaceService.isAndroidNativeProject(baseDir)
        val ndkHeader = if (isAndroid) "Android NDK & JNI" else "Android NDK & JNI (Optional — Mobile)"
        toolsContent.addRow(TitledSeparator(ndkHeader), 4)

        val ndkBody = JPanel(GridLayout(2, 1, 0, 6)).apply {
            isOpaque = false
            val row1 = JPanel(BorderLayout(6, 0)).apply {
                isOpaque = false
                val left = JPanel(FlowLayout(FlowLayout.LEFT, 6, 0)).apply {
                    isOpaque = false
                    add(JBLabel("ABI:"))
                    abiCombo.addActionListener {
                        RustWhereSettings.getInstance(project).state.selectedAbi = selectedAbi()
                    }
                    add(abiCombo)
                }
                add(left, BorderLayout.WEST)
                add(slimButton("Build JNI (.so)", AllIcons.Actions.Compile) {
                    val base = project.basePath ?: return@slimButton
                    val abi = selectedAbi()
                    runCommand(
                        "rustwhere android build --abi $abi",
                        "rustwhere",
                        listOf("android", "build", "--workspace", base, "--abi", abi),
                        base
                    )
                }, BorderLayout.CENTER)
            }
            val row2 = JPanel(GridLayout(1, 2, 6, 0)).apply {
                isOpaque = false
                add(slimButton("Copy Symbol Dir", AllIcons.Actions.Copy) {
                    val symbolDir = resolveSymbolDir()
                    CopyPasteManager.getInstance().setContents(StringSelection(symbolDir))
                    appendOutput("[copied] Symbol Dir:\n  $symbolDir\n")
                })
                add(slimButton("ADB & LLDB Guide", AllIcons.Actions.Help) { showAdbAttachGuide() })
            }
            add(row1)
            add(row2)
        }
        toolsContent.addRow(makeCard(ndkBody), 10)

        // 3. AI MCP Bridge section
        toolsContent.addRow(TitledSeparator("AI Agent MCP Bridge"), 4)
        val mcpRow = JPanel(GridLayout(1, 2, 6, 0)).apply {
            isOpaque = false
            add(slimButton("Check MCP", AllIcons.Actions.Find) {
                val base = project.basePath ?: return@slimButton
                runCommand("rustwhere install --dry-run", "rustwhere", listOf("install", "--dry-run"), base)
            })
            add(slimButton("Install MCP", AllIcons.Actions.Install) {
                val base = project.basePath ?: return@slimButton
                runCommand("rustwhere install", "rustwhere", listOf("install"), base)
            })
        }
        toolsContent.addRow(makeCard(mcpRow), 6)
        toolsContent.finishVerticalGlue()
        return toolsContent
    }

    private fun renderRunTargetCards() {
        // Keep the top 2 rows (actionsGrid + TitledSeparator) and rebuild target cards below
        while (runContent.componentCount > 2) {
            runContent.remove(runContent.componentCount - 1)
        }
        val baseRows = 2
        var idx = baseRows

        fun addCardRow(c: JComponent, gap: Int = 6) {
            val gbc = GridBagConstraints().apply {
                gridx = 0
                gridy = idx++
                weightx = 1.0
                weighty = 0.0
                fill = GridBagConstraints.HORIZONTAL
                anchor = GridBagConstraints.NORTHWEST
                insets = JBUI.insets(0, 0, gap, 0)
            }
            runContent.add(c, gbc)
        }

        if (crates.isEmpty()) {
            addCardRow(JBLabel("No Cargo.toml detected in this workspace.").apply { foreground = subtleText })
        } else {
            for (crate in crates) {
                // Filter out noisy custom-build (build.rs) entries from main list
                val runnableTargets = crate.targets.filter { !it.kinds.contains("custom-build") }
                if (runnableTargets.isEmpty()) continue

                val body = JPanel(BorderLayout(0, 6)).apply {
                    isOpaque = false
                    val cardHead = JPanel(BorderLayout(6, 0)).apply {
                        isOpaque = false
                        add(JBLabel("${crate.name}  v${crate.version}").apply {
                            font = font.deriveFont(Font.BOLD, 12f)
                        }, BorderLayout.CENTER)
                        add(slimButton("Cargo.toml", null) {
                            openFileInEditor(crate.manifestPath, 1)
                        }, BorderLayout.EAST)
                    }
                    add(cardHead, BorderLayout.NORTH)

                    val list = JPanel(GridBagLayout()).apply { isOpaque = false }
                    runnableTargets.forEachIndexed { tIdx, target ->
                        val row = JPanel(BorderLayout(6, 0)).apply {
                            isOpaque = false
                            border = JBUI.Borders.empty(2, 0)
                            val lbl = JBLabel("[${target.runnableKind}] ${target.name}").apply {
                                toolTipText = target.srcPath
                            }
                            add(lbl, BorderLayout.CENTER)

                            val btns = JPanel(FlowLayout(FlowLayout.RIGHT, 4, 0)).apply { isOpaque = false }
                            if (target.isBin || target.isExample) {
                                btns.add(slimButton("Run", AllIcons.Actions.Execute) {
                                    RustWhereRunConfigHelper.executeCargoTarget(project, crate, target, testOnly = false)
                                })
                            }
                            if (target.isBin || target.isExample || target.isTest || target.isLib) {
                                btns.add(slimButton("Debug", AllIcons.Actions.StartDebugger) {
                                    if (!RustWhereLspBridge.isLsp4ijAvailable()) {
                                        appendOutput("[dap] LSP4IJ Debug Adapter unavailable.\n")
                                        return@slimButton
                                    }
                                    RustWhereRunConfigHelper.executeCargoTarget(
                                        project = project,
                                        crate = crate,
                                        target = target,
                                        testOnly = target.isTest || target.isLib,
                                        executor = com.intellij.execution.executors.DefaultDebugExecutor.getDebugExecutorInstance()
                                    )
                                })
                                btns.add(slimButton("Test", AllIcons.RunConfigurations.TestState.Run) {
                                    RustWhereRunConfigHelper.executeCargoTarget(project, crate, target, testOnly = true)
                                })
                            }
                            add(btns, BorderLayout.EAST)
                        }
                        val rgbc = GridBagConstraints().apply {
                            gridx = 0
                            gridy = tIdx
                            weightx = 1.0
                            fill = GridBagConstraints.HORIZONTAL
                            anchor = GridBagConstraints.WEST
                        }
                        list.add(row, rgbc)
                    }
                    add(list, BorderLayout.CENTER)
                }
                addCardRow(makeCard(body), 8)
            }
        }
        val glueGbc = GridBagConstraints().apply {
            gridx = 0
            gridy = idx
            weightx = 1.0
            weighty = 1.0
            fill = GridBagConstraints.BOTH
        }
        runContent.add(Box.createGlue(), glueGbc)
        runContent.revalidate()
        runContent.repaint()
    }

    private fun reloadWorkspaceAsync() {
        statusLabel.text = "Scanning Cargo crates..."
        ApplicationManager.getApplication().executeOnPooledThread {
            val loaded = CargoWorkspaceService.loadWorkspaceCrates(project)
            ApplicationManager.getApplication().invokeLater {
                crates = loaded
                statusLabel.text = if (loaded.isEmpty()) {
                    "No Cargo.toml detected"
                } else {
                    "${loaded.size} crate(s) • ${loaded.sumOf { t -> t.targets.count { !it.kinds.contains("custom-build") } }} target(s)"
                }
                renderRunTargetCards()
                refreshCrateSelector()
            }
        }
    }

    private fun refreshCrateSelector() {
        suppressCrateSelection = true
        val prev = crateSelector.selectedItem as? String
        crateSelector.removeAllItems()
        for (c in crates) {
            crateSelector.addItem(c.name)
        }
        val activePath = FileEditorManager.getInstance(project).selectedFiles.firstOrNull()?.path
        val matchedByEditor = activePath?.let { path ->
            crates.filter { path.startsWith(it.crateDir + File.separator) || path == it.manifestPath }
                .maxByOrNull { it.crateDir.length }
        }
        val rootCrate = project.basePath?.let { base -> crates.find { it.crateDir == base } }
        when {
            prev != null && crates.any { it.name == prev } -> crateSelector.selectedItem = prev
            matchedByEditor != null -> crateSelector.selectedItem = matchedByEditor.name
            rootCrate != null -> crateSelector.selectedItem = rootCrate.name
        }
        suppressCrateSelection = false
        renderSelectedCrateDetails()
    }

    private fun selectedCrate(): CargoCrateInfo? {
        val name = crateSelector.selectedItem as? String ?: return crates.firstOrNull()
        return crates.find { it.name == name } ?: crates.firstOrNull()
    }

    private fun renderSelectedCrateDetails() {
        crateFeaturesWrap.removeAll()
        depsHolder.removeAll()
        val crate = selectedCrate()
        if (crate == null) {
            crateFeaturesWrap.add(JBLabel("No crate selected").apply { foreground = subtleText; font = font.deriveFont(11f) })
            depsHolder.add(JBLabel("No dependencies").apply { foreground = subtleText; font = font.deriveFont(11f) })
        } else {
            val activeFeatures = RustWhereSettings.getInstance(project).state.cargoFeatures.toHashSet()
            if (crate.features.isEmpty()) {
                crateFeaturesWrap.add(JBLabel("No custom features in ${crate.name}").apply {
                    foreground = subtleText
                    font = font.deriveFont(11f)
                })
            } else {
                for ((feat, implied) in crate.features) {
                    val cb = JBCheckBox(feat, activeFeatures.contains(feat)).apply {
                        isOpaque = false
                        if (implied.isNotEmpty()) toolTipText = "Enables: ${implied.joinToString(", ")}"
                    }
                    crateFeaturesWrap.add(cb)
                }
            }

            if (crate.dependencies.isEmpty()) {
                depsHolder.add(makeCard(JBLabel("No dependencies in ${crate.name}").apply { foreground = subtleText }))
            } else {
                val depGrid = JPanel(GridBagLayout()).apply { isOpaque = false }
                crate.dependencies.sortedBy { it.name }.forEachIndexed { i, dep ->
                    val row = JPanel(BorderLayout(6, 0)).apply {
                        isOpaque = false
                        border = JBUI.Borders.empty(2, 0)
                        val kindTag = if (dep.kind == "normal") "" else " [${dep.kind}]"
                        add(JBLabel("${dep.name}  ${dep.req}$kindTag").apply {
                            font = font.deriveFont(12f)
                        }, BorderLayout.CENTER)
                        val btns = JPanel(FlowLayout(FlowLayout.RIGHT, 4, 0)).apply { isOpaque = false }
                        btns.add(slimButton("Update", null) {
                            runCommand(
                                "cargo update -p ${dep.name}",
                                CargoWorkspaceService.resolveCargoExecutable(),
                                listOf("update", "--manifest-path", crate.manifestPath, "-p", dep.name),
                                crate.crateDir
                            ) { reloadWorkspaceAsync() }
                        })
                        btns.add(slimButton("Remove", AllIcons.Actions.GC) {
                            runCommand(
                                "cargo remove ${dep.name}",
                                CargoWorkspaceService.resolveCargoExecutable(),
                                listOf("remove", "--manifest-path", crate.manifestPath, dep.name),
                                crate.crateDir
                            ) { reloadWorkspaceAsync() }
                        })
                        add(btns, BorderLayout.EAST)
                    }
                    val gbc = GridBagConstraints().apply {
                        gridx = 0
                        gridy = i
                        weightx = 1.0
                        fill = GridBagConstraints.HORIZONTAL
                        anchor = GridBagConstraints.WEST
                    }
                    depGrid.add(row, gbc)
                }
                depsHolder.add(makeCard(depGrid))
            }
        }
        crateFeaturesWrap.revalidate()
        crateFeaturesWrap.repaint()
        depsHolder.revalidate()
        depsHolder.repaint()
        workspaceContent.revalidate()
    }

    private fun applyFeatureSettings() {
        val state = RustWhereSettings.getInstance(project).state
        state.allFeatures = allFeaturesCheck.isSelected
        val selected = mutableListOf<String>()
        for (i in 0 until crateFeaturesWrap.componentCount) {
            val cb = crateFeaturesWrap.getComponent(i) as? JBCheckBox ?: continue
            if (cb.isSelected) selected.add(cb.text)
        }
        state.cargoFeatures = selected
        val restarted = RustWhereLspBridge.restartLspServer(project)
        appendOutput(
            "[features] allFeatures=${state.allFeatures}, features=${selected.ifEmpty { listOf("<default>") }}" +
                if (restarted) " — restarted rustwhereLsp.\n" else ".\n"
        )
    }

    private fun searchCratesAsync() {
        val query = crateSearchField.text.trim()
        if (query.isEmpty()) return
        cratesResultsHolder.removeAll()
        cratesResultsHolder.add(JBLabel("Searching crates.io for '$query'...").apply {
            border = JBUI.Borders.emptyTop(4)
            foreground = subtleText
        })
        cratesResultsHolder.revalidate()

        ApplicationManager.getApplication().executeOnPooledThread {
            val result = runCatching { CargoWorkspaceService.searchCrates(query) }
            ApplicationManager.getApplication().invokeLater {
                cratesResultsHolder.removeAll()
                result.onFailure { err ->
                    cratesResultsHolder.add(JBLabel("Search failed: ${err.message}").apply { foreground = JBColor.RED })
                }.onSuccess { items ->
                    if (items.isEmpty()) {
                        cratesResultsHolder.add(JBLabel("No crates found for '$query'.").apply { foreground = subtleText })
                    } else {
                        val grid = JPanel(GridBagLayout()).apply {
                            isOpaque = false
                            border = JBUI.Borders.emptyTop(6)
                        }
                        items.forEachIndexed { idx, item ->
                            val gbc = GridBagConstraints().apply {
                                gridx = 0
                                gridy = idx
                                weightx = 1.0
                                fill = GridBagConstraints.HORIZONTAL
                                insets = JBUI.insets(0, 0, 6, 0)
                            }
                            grid.add(buildCrateResultCard(item), gbc)
                        }
                        cratesResultsHolder.add(grid)
                    }
                }
                cratesResultsHolder.revalidate()
                workspaceContent.revalidate()
            }
        }
    }

    private fun buildCrateResultCard(item: CratesIoSearchItem): JComponent {
        val inner = JPanel(BorderLayout(0, 4)).apply { isOpaque = false }
        val optionsHost = JPanel(BorderLayout(0, 4)).apply {
            isOpaque = false
            isVisible = false
        }
        val versionCombo = ComboBox(arrayOf(item.newestVersion))
        val featureChecksPanel = JPanel(WrapFlowLayout(6, 2)).apply { isOpaque = false }
        var loadedDetails: CratesIoDetails? = null

        val header = JPanel(BorderLayout(6, 0)).apply {
            isOpaque = false
            add(JBLabel("${item.name} (${item.newestVersion})").apply {
                font = font.deriveFont(Font.BOLD, 12f)
            }, BorderLayout.CENTER)
            val btns = JPanel(FlowLayout(FlowLayout.RIGHT, 4, 0)).apply { isOpaque = false }
            btns.add(slimButton("Options", null) {
                optionsHost.isVisible = !optionsHost.isVisible
                if (optionsHost.isVisible && loadedDetails == null) {
                    featureChecksPanel.removeAll()
                    featureChecksPanel.add(JBLabel("Loading versions...").apply { foreground = subtleText })
                    ApplicationManager.getApplication().executeOnPooledThread {
                        val details = runCatching { CargoWorkspaceService.fetchCrateDetails(item.name) }.getOrNull()
                        ApplicationManager.getApplication().invokeLater {
                            loadedDetails = details
                            versionCombo.removeAllItems()
                            (details?.versions ?: listOf(item.newestVersion)).forEach { versionCombo.addItem(it) }
                            val renderFeats = {
                                featureChecksPanel.removeAll()
                                val ver = versionCombo.selectedItem as? String ?: item.newestVersion
                                val feats = details?.versionFeatures?.get(ver).orEmpty()
                                if (feats.isEmpty()) {
                                    featureChecksPanel.add(JBLabel("No optional features").apply { foreground = subtleText })
                                } else {
                                    feats.take(18).forEach { f ->
                                        featureChecksPanel.add(JBCheckBox(f).apply { isOpaque = false })
                                    }
                                }
                                featureChecksPanel.revalidate()
                                inner.revalidate()
                            }
                            versionCombo.addActionListener { renderFeats() }
                            renderFeats()
                        }
                    }
                }
                inner.revalidate()
                workspaceContent.revalidate()
            })
            btns.add(slimButton("Add", AllIcons.General.Add) {
                val crate = selectedCrate() ?: run {
                    appendOutput("[crates.io] Open or select a crate first.\n")
                    return@slimButton
                }
                val chosenVer = (versionCombo.selectedItem as? String)?.takeIf { it.isNotBlank() } ?: item.newestVersion
                val chosenFeats = mutableListOf<String>()
                for (i in 0 until featureChecksPanel.componentCount) {
                    val cb = featureChecksPanel.getComponent(i) as? JBCheckBox ?: continue
                    if (cb.isSelected) chosenFeats.add(cb.text)
                }
                val args = mutableListOf("add", "--manifest-path", crate.manifestPath, "${item.name}@$chosenVer")
                if (chosenFeats.isNotEmpty()) {
                    args.add("--features")
                    args.add(chosenFeats.joinToString(","))
                }
                runCommand(
                    "cargo add ${item.name}@$chosenVer",
                    CargoWorkspaceService.resolveCargoExecutable(),
                    args,
                    crate.crateDir
                ) { reloadWorkspaceAsync() }
            })
            add(btns, BorderLayout.EAST)
        }

        val descText = item.description.ifBlank { "Downloads: ${item.downloads}" }
        val descLabel = JBLabel("<html><body style='width:240px'>${escapeHtml(descText.take(140))}</body></html>").apply {
            font = font.deriveFont(11f)
            foreground = subtleText
        }

        optionsHost.add(JPanel(FlowLayout(FlowLayout.LEFT, 4, 2)).apply {
            isOpaque = false
            add(JBLabel("Version:").apply { font = font.deriveFont(11f) })
            add(versionCombo)
        }, BorderLayout.NORTH)
        optionsHost.add(featureChecksPanel, BorderLayout.CENTER)

        inner.add(header, BorderLayout.NORTH)
        inner.add(descLabel, BorderLayout.CENTER)
        inner.add(optionsHost, BorderLayout.SOUTH)

        return JBPanel<JBPanel<*>>(BorderLayout()).apply {
            isOpaque = true
            background = UIUtil.getPanelBackground()
            border = JBUI.Borders.compound(
                JBUI.Borders.customLine(cardBorderColor, 1),
                JBUI.Borders.empty(6, 8)
            )
            add(inner, BorderLayout.CENTER)
        }
    }

    private fun runDoctorCardsAsync() {
        doctorHolder.removeAll()
        doctorHolder.add(JBLabel("Checking toolchain...").apply { foreground = subtleText })
        doctorHolder.revalidate()

        ApplicationManager.getApplication().executeOnPooledThread {
            val result = runCatching { CargoWorkspaceService.runDoctorJson(project.basePath) }
            ApplicationManager.getApplication().invokeLater {
                doctorHolder.removeAll()
                result.onFailure { err ->
                    doctorHolder.add(JBLabel("Doctor failed: ${err.message}").apply { foreground = JBColor.RED })
                }.onSuccess { checks ->
                    val grid = JPanel(GridBagLayout()).apply { isOpaque = false }
                    checks.forEachIndexed { idx, c ->
                        val gbc = GridBagConstraints().apply {
                            gridx = 0
                            gridy = idx
                            weightx = 1.0
                            fill = GridBagConstraints.HORIZONTAL
                            insets = JBUI.insets(0, 0, 5, 0)
                        }
                        grid.add(buildDoctorRow(c), gbc)
                    }
                    doctorHolder.add(grid)
                }
                doctorHolder.revalidate()
                toolsContent.revalidate()
            }
        }
    }

    private fun buildDoctorRow(check: DoctorCheckItem): JComponent {
        val inner = JPanel(BorderLayout(8, 2)).apply { isOpaque = false }
        val badgeColor = when (check.status.lowercase()) {
            "ok" -> JBColor(Color(0x389E5D), Color(0x57B977))
            "warn" -> JBColor(Color(0xB26A00), Color(0xE0A84B))
            else -> JBColor.RED
        }
        val top = JPanel(BorderLayout(6, 0)).apply {
            isOpaque = false
            add(JBLabel(check.name).apply { font = font.deriveFont(Font.BOLD, 12f) }, BorderLayout.CENTER)
            add(JBLabel(check.status.uppercase()).apply {
                font = font.deriveFont(Font.BOLD, 10f)
                foreground = badgeColor
            }, BorderLayout.EAST)
        }
        val hintLine = if (!check.hint.isNullOrBlank()) "<br/><i>${escapeHtml(check.hint)}</i>" else ""
        val detail = JBLabel("<html><body style='width:240px'>${escapeHtml(check.detail)}$hintLine</body></html>").apply {
            font = font.deriveFont(11f)
            foreground = subtleText
        }
        inner.add(top, BorderLayout.NORTH)
        inner.add(detail, BorderLayout.CENTER)

        if (check.status.lowercase() != "ok") {
            if (check.name.contains("rust-analyzer")) {
                inner.add(JPanel(FlowLayout(FlowLayout.RIGHT, 0, 2)).apply {
                    isOpaque = false
                    add(slimButton("Install rust-analyzer", AllIcons.Actions.Install) {
                        runCommand("rustup component add rust-analyzer", "rustup", listOf("component", "add", "rust-analyzer"), project.basePath) {
                            runDoctorCardsAsync()
                        }
                    })
                }, BorderLayout.SOUTH)
            } else if (check.name.contains("cargo-ndk") && check.detail.contains("cargo-ndk=false")) {
                inner.add(JPanel(FlowLayout(FlowLayout.RIGHT, 0, 2)).apply {
                    isOpaque = false
                    add(slimButton("Install cargo-ndk", AllIcons.Actions.Install) {
                        runCommand(
                            "cargo install cargo-ndk",
                            CargoWorkspaceService.resolveCargoExecutable(),
                            listOf("install", "cargo-ndk"),
                            project.basePath
                        ) { runDoctorCardsAsync() }
                    })
                }, BorderLayout.SOUTH)
            }
        }
        return makeCard(inner)
    }

    private fun makeCard(content: JComponent): JComponent = JBPanel<JBPanel<*>>(BorderLayout()).apply {
        isOpaque = true
        background = cardBg
        border = JBUI.Borders.compound(
            JBUI.Borders.customLine(cardBorderColor, 1),
            JBUI.Borders.empty(8, 10)
        )
        add(content, BorderLayout.CENTER)
    }

    private fun slimButton(text: String, icon: Icon?, onClick: (() -> Unit)? = null): JButton = JButton(text, icon).apply {
        isFocusable = false
        font = font.deriveFont(11f)
        margin = JBUI.insets(2, 6)
        if (onClick != null) {
            addActionListener { onClick() }
        }
    }

    private fun expandMacroAtCursor() {
        val editor = FileEditorManager.getInstance(project).selectedTextEditor
        val vFile = editor?.let { FileDocumentManager.getInstance().getFile(it.document) }
        if (editor == null || vFile == null || vFile.extension != "rs") {
            appendOutput("[macro] Open a .rs file and place the cursor on a macro invocation.\n")
            return
        }
        val pos = editor.caretModel.logicalPosition
        val line1 = pos.line + 1
        val col1 = pos.column + 1
        val base = project.basePath ?: File(vFile.path).parent
        appendOutput("[macro] Expanding ${vFile.name}:$line1:$col1 via MCP bridge...\n")
        ApplicationManager.getApplication().executeOnPooledThread {
            val req = """{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{}}}""" + "\n" +
                """{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"rust_expand_macro","arguments":{"file_path":"${escapeJson(vFile.path)}","line":$line1,"column":$col1}}}""" + "\n"
            val cmd = RustWhereBinaryResolver.commandLine("rustwhere", listOf("mcp", "--workspace", base), base)
            val result = runCatching {
                val p = cmd.createProcess()
                p.outputStream.use { it.write(req.toByteArray()) }
                p.inputStream.bufferedReader().readText()
            }
            ApplicationManager.getApplication().invokeLater {
                result.onFailure { appendOutput("[macro error] ${it.message}\n") }
                    .onSuccess { raw -> appendOutput("$raw\n") }
            }
        }
    }

    private fun showAdbAttachGuide() {
        val symbolDir = resolveSymbolDir()
        appendOutput(
            buildString {
                appendLine("=== Android Studio Native / Rust LLDB Attach Guide ===")
                appendLine("1) Unstripped Symbol Dir (${selectedAbi()}):")
                appendLine("   $symbolDir")
                appendLine("2) Edit Configurations -> Debugger:")
                appendLine("   - Debug type: Dual (Java + Native) or Native Only")
                appendLine("   - Symbol Directories: add the path above")
                appendLine("3) Run -> Attach Debugger to Android Process -> choose app package")
                appendLine("4) Checking connected adb devices...")
            }
        )
        runCommand("adb devices -l", "adb", listOf("devices", "-l"), project.basePath)
    }

    private fun selectedAbi(): String = (abiCombo.selectedItem as? String) ?: "arm64-v8a"

    private fun resolveSymbolDir(): String {
        lastDetectedSymbolDir?.let { return it }
        val basePath = project.basePath ?: "."
        val triple = abiTargets[selectedAbi()] ?: "aarch64-linux-android"
        return File(basePath, "target/$triple/debug").absolutePath
    }

    private fun openFileInEditor(path: String, line1: Int) {
        val vf = LocalFileSystem.getInstance().refreshAndFindFileByPath(path) ?: return
        FileEditorManager.getInstance(project).openTextEditor(
            OpenFileDescriptor(project, vf, (line1 - 1).coerceAtLeast(0), 0),
            true
        )
    }

    private fun appendOutput(text: String) {
        ApplicationManager.getApplication().invokeLater {
            setConsoleVisible(true)
            outputArea.append(text)
            outputArea.caretPosition = outputArea.document.length
        }
    }

    private fun runCommand(
        title: String,
        executable: String,
        args: List<String>,
        workDir: String?,
        onSuccess: (() -> Unit)? = null
    ) {
        appendOutput("\n$ $executable ${args.joinToString(" ")}\n")
        val cmd = RustWhereBinaryResolver.commandLine(executable, args, workDir)
        try {
            val handler = OSProcessHandler(cmd)
            handler.addProcessListener(object : ProcessAdapter() {
                override fun onTextAvailable(event: ProcessEvent, outputType: Key<*>) {
                    val line = event.text
                    extractSymbolDir(line)?.let { lastDetectedSymbolDir = it }
                    appendOutput(line)
                }

                override fun processTerminated(event: ProcessEvent) {
                    appendOutput("[$title exited with code ${event.exitCode}]\n")
                    if (event.exitCode == 0 && onSuccess != null) {
                        ApplicationManager.getApplication().invokeLater { onSuccess() }
                    }
                }
            })
            handler.startNotify()
        } catch (t: Throwable) {
            appendOutput("[failed to spawn '$executable']: ${t.message ?: t.javaClass.simpleName}\n")
        }
    }

    private fun extractSymbolDir(text: String): String? {
        for (rawLine in text.lines()) {
            val trimmed = rawLine.trim()
            val marker = "Symbol Dir:"
            val idx = trimmed.indexOf(marker)
            if (idx >= 0) {
                val candidate = trimmed.substring(idx + marker.length).trim()
                if (candidate.isNotEmpty()) return candidate
            }
        }
        return null
    }

    private fun escapeHtml(s: String): String =
        s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")

    private fun escapeJson(s: String): String =
        s.replace("\\", "\\\\").replace("\"", "\\\"")
}
