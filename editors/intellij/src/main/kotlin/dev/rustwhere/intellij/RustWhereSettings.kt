package dev.rustwhere.intellij

import com.intellij.openapi.components.PersistentStateComponent
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage
import com.intellij.openapi.project.Project

@Service(Service.Level.PROJECT)
@State(name = "RustWhereSettings", storages = [Storage("rustwhere.xml")])
class RustWhereSettings : PersistentStateComponent<RustWhereSettings.State> {
    data class State(
        var cargoFeatures: MutableList<String> = mutableListOf(),
        var allFeatures: Boolean = false,
        var selectedAbi: String = "arm64-v8a"
    )

    private var myState = State()

    override fun getState(): State = myState

    override fun loadState(state: State) {
        myState = state
    }

    companion object {
        fun getInstance(project: Project): RustWhereSettings =
            project.getService(RustWhereSettings::class.java)
    }
}
