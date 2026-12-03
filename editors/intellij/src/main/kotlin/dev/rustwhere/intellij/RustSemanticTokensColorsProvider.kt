package dev.rustwhere.intellij

import com.intellij.openapi.editor.colors.TextAttributesKey
import com.intellij.psi.PsiFile
import com.redhat.devtools.lsp4ij.features.semanticTokens.SemanticTokensColorsProvider

class RustSemanticTokensColorsProvider : SemanticTokensColorsProvider {
    override fun getTextAttributesKey(
        tokenType: String,
        tokenModifiers: MutableList<String>,
        file: PsiFile
    ): TextAttributesKey? {
        return when (tokenType) {
            "comment" -> if ("documentation" in tokenModifiers) {
                RustHighlightKeys.DOC_COMMENT
            } else {
                RustHighlightKeys.COMMENT
            }
            "keyword" -> if ("controlFlow" in tokenModifiers) {
                RustHighlightKeys.CONTROL_KEYWORD
            } else {
                RustHighlightKeys.KEYWORD
            }
            "string", "formatSpecifier", "escapeSequence" -> RustHighlightKeys.STRING
            "number" -> RustHighlightKeys.NUMBER
            "operator", "arithmetic", "bitwise", "comparison", "logical" -> RustHighlightKeys.OPERATOR
            "function", "method" -> {
                if ("declaration" in tokenModifiers || "definition" in tokenModifiers) {
                    RustHighlightKeys.FUNCTION_DECL
                } else {
                    RustHighlightKeys.FUNCTION_CALL
                }
            }
            "macro", "macroBang", "derive" -> RustHighlightKeys.MACRO
            "attribute", "decorator", "builtinAttribute", "toolModule" -> RustHighlightKeys.ATTRIBUTE
            "struct", "enum", "union", "typeAlias", "builtinType", "selfTypeKeyword" ->
                RustHighlightKeys.TYPE_NAME
            "interface", "trait" -> RustHighlightKeys.TRAIT_NAME
            "typeParameter" -> RustHighlightKeys.TYPE_PARAM
            "enumMember" -> RustHighlightKeys.ENUM_VARIANT
            "property" -> RustHighlightKeys.FIELD
            "parameter" -> RustHighlightKeys.PARAMETER
            "variable" -> when {
                "constant" in tokenModifiers || "static" in tokenModifiers -> RustHighlightKeys.ENUM_VARIANT
                "mutable" in tokenModifiers -> RustHighlightKeys.MUTABLE_VAR
                else -> RustHighlightKeys.IDENTIFIER
            }
            "namespace", "crateRoot" -> RustHighlightKeys.NAMESPACE
            "lifetime", "label" -> RustHighlightKeys.LIFETIME
            "constParameter", "generic" -> RustHighlightKeys.ENUM_VARIANT
            else -> null
        }
    }
}
