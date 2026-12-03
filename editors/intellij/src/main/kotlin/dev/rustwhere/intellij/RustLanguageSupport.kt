package dev.rustwhere.intellij

import com.intellij.extapi.psi.ASTWrapperPsiElement
import com.intellij.extapi.psi.PsiFileBase
import com.intellij.lang.ASTNode
import com.intellij.lang.BracePair
import com.intellij.lang.Commenter
import com.intellij.lang.Language
import com.intellij.lang.PairedBraceMatcher
import com.intellij.lang.ParserDefinition
import com.intellij.lang.PsiBuilder
import com.intellij.lang.PsiParser
import com.intellij.lexer.Lexer
import com.intellij.lexer.LexerBase
import com.intellij.openapi.editor.DefaultLanguageHighlighterColors
import com.intellij.openapi.editor.colors.TextAttributesKey
import com.intellij.openapi.fileTypes.LanguageFileType
import com.intellij.openapi.fileTypes.SyntaxHighlighter
import com.intellij.openapi.fileTypes.SyntaxHighlighterBase
import com.intellij.openapi.fileTypes.SyntaxHighlighterFactory
import com.intellij.openapi.options.colors.AttributesDescriptor
import com.intellij.openapi.options.colors.ColorDescriptor
import com.intellij.openapi.options.colors.ColorSettingsPage
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.IconLoader
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.FileViewProvider
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiFile
import com.intellij.psi.TokenType
import com.intellij.psi.tree.IElementType
import com.intellij.psi.tree.IFileElementType
import com.intellij.psi.tree.TokenSet
import javax.swing.Icon

object RustLanguage : Language("Rust") {
    private fun readResolve(): Any = RustLanguage
    override fun isCaseSensitive(): Boolean = true
    override fun getDisplayName(): String = "Rust"
}

class RustFileType private constructor() : LanguageFileType(RustLanguage) {
    override fun getName(): String = "Rust"
    override fun getDescription(): String = "Rust source file"
    override fun getDefaultExtension(): String = "rs"
    override fun getIcon(): Icon = IconLoader.getIcon("/icons/rustFile.svg", RustFileType::class.java)

    companion object {
        @JvmField
        val INSTANCE = RustFileType()
    }
}

class RustElementType(debugName: String) : IElementType(debugName, RustLanguage)

object RustTokenTypes {
    val KEYWORD = RustElementType("KEYWORD")
    val CONTROL_KEYWORD = RustElementType("CONTROL_KEYWORD")
    val STRING = RustElementType("STRING")
    val NUMBER = RustElementType("NUMBER")
    val COMMENT = RustElementType("COMMENT")
    val DOC_COMMENT = RustElementType("DOC_COMMENT")
    val MACRO = RustElementType("MACRO")
    val LIFETIME = RustElementType("LIFETIME")
    val ATTRIBUTE = RustElementType("ATTRIBUTE")
    val TYPE_NAME = RustElementType("TYPE_NAME")
    val IDENTIFIER = RustElementType("IDENTIFIER")
    val OPERATOR = RustElementType("OPERATOR")
    val LBRACE = RustElementType("LBRACE")
    val RBRACE = RustElementType("RBRACE")
    val LBRACKET = RustElementType("LBRACKET")
    val RBRACKET = RustElementType("RBRACKET")
    val LPAREN = RustElementType("LPAREN")
    val RPAREN = RustElementType("RPAREN")
    val SEMICOLON = RustElementType("SEMICOLON")
    val BAD_CHARACTER = TokenType.BAD_CHARACTER
}

object RustHighlightKeys {
    val KEYWORD: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_KEYWORD",
        DefaultLanguageHighlighterColors.KEYWORD
    )
    val CONTROL_KEYWORD: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_CONTROL_KEYWORD",
        DefaultLanguageHighlighterColors.KEYWORD
    )
    val STRING: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_STRING",
        DefaultLanguageHighlighterColors.STRING
    )
    val NUMBER: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_NUMBER",
        DefaultLanguageHighlighterColors.NUMBER
    )
    val COMMENT: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_COMMENT",
        DefaultLanguageHighlighterColors.LINE_COMMENT
    )
    val DOC_COMMENT: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_DOC_COMMENT",
        DefaultLanguageHighlighterColors.DOC_COMMENT
    )
    val FUNCTION_DECL: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_FUNCTION_DECL",
        DefaultLanguageHighlighterColors.FUNCTION_DECLARATION
    )
    val FUNCTION_CALL: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_FUNCTION_CALL",
        DefaultLanguageHighlighterColors.FUNCTION_CALL
    )
    val TYPE_NAME: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_TYPE_NAME",
        DefaultLanguageHighlighterColors.CLASS_NAME
    )
    val TRAIT_NAME: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_TRAIT_NAME",
        DefaultLanguageHighlighterColors.INTERFACE_NAME
    )
    val TYPE_PARAM: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_TYPE_PARAM",
        DefaultLanguageHighlighterColors.CLASS_REFERENCE
    )
    val MACRO: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_MACRO",
        DefaultLanguageHighlighterColors.METADATA
    )
    val ATTRIBUTE: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_ATTRIBUTE",
        DefaultLanguageHighlighterColors.METADATA
    )
    val LIFETIME: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_LIFETIME",
        DefaultLanguageHighlighterColors.METADATA
    )
    val ENUM_VARIANT: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_ENUM_VARIANT",
        DefaultLanguageHighlighterColors.CONSTANT
    )
    val FIELD: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_FIELD",
        DefaultLanguageHighlighterColors.INSTANCE_FIELD
    )
    val PARAMETER: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_PARAMETER",
        DefaultLanguageHighlighterColors.PARAMETER
    )
    val MUTABLE_VAR: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_MUTABLE_VAR",
        DefaultLanguageHighlighterColors.LOCAL_VARIABLE
    )
    val NAMESPACE: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_NAMESPACE",
        DefaultLanguageHighlighterColors.IDENTIFIER
    )
    val OPERATOR: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_OPERATOR",
        DefaultLanguageHighlighterColors.OPERATION_SIGN
    )
    val BRACES: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_BRACES",
        DefaultLanguageHighlighterColors.BRACES
    )
    val BRACKETS: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_BRACKETS",
        DefaultLanguageHighlighterColors.BRACKETS
    )
    val PARENTHESES: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_PARENTHESES",
        DefaultLanguageHighlighterColors.PARENTHESES
    )
    val SEMICOLON: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_SEMICOLON",
        DefaultLanguageHighlighterColors.SEMICOLON
    )
    val IDENTIFIER: TextAttributesKey = TextAttributesKey.createTextAttributesKey(
        "RUSTWHERE_IDENTIFIER",
        DefaultLanguageHighlighterColors.IDENTIFIER
    )
}

class RustLexer : LexerBase() {
    private var buffer: CharSequence = ""
    private var startOffset: Int = 0
    private var endOffset: Int = 0
    private var tokenStart: Int = 0
    private var tokenEnd: Int = 0
    private var tokenType: IElementType? = null

    private val declKeywords = hashSetOf(
        "as", "async", "await", "const", "crate", "dyn", "enum", "extern", "false",
        "fn", "impl", "in", "let", "mod", "move", "mut", "pub", "ref", "self", "Self",
        "static", "struct", "super", "trait", "true", "type", "unsafe", "use", "where",
        "abstract", "become", "box", "do", "final", "macro", "override", "priv", "try",
        "typeof", "unsized", "virtual", "yield", "gen"
    )

    private val controlKeywords = hashSetOf(
        "break", "continue", "else", "for", "if", "loop", "match", "return", "while"
    )

    override fun start(buffer: CharSequence, startOffset: Int, endOffset: Int, initialState: Int) {
        this.buffer = buffer
        this.startOffset = startOffset
        this.endOffset = endOffset
        this.tokenStart = startOffset
        this.tokenEnd = startOffset
        this.tokenType = null
        advance()
    }

    override fun getState(): Int = 0
    override fun getTokenType(): IElementType? = tokenType
    override fun getTokenStart(): Int = tokenStart
    override fun getTokenEnd(): Int = tokenEnd
    override fun getBufferSequence(): CharSequence = buffer
    override fun getBufferEnd(): Int = endOffset

    override fun advance() {
        val pos = tokenEnd
        if (pos >= endOffset) {
            tokenStart = endOffset
            tokenEnd = endOffset
            tokenType = null
            return
        }
        tokenStart = pos
        val c = buffer[pos]

        // Whitespace
        if (c.isWhitespace()) {
            var p = pos + 1
            while (p < endOffset && buffer[p].isWhitespace()) p++
            tokenEnd = p
            tokenType = TokenType.WHITE_SPACE
            return
        }

        // Line / Doc comment
        if (c == '/' && pos + 1 < endOffset && buffer[pos + 1] == '/') {
            val isDoc = pos + 2 < endOffset && (buffer[pos + 2] == '/' || buffer[pos + 2] == '!')
            var p = pos + 2
            while (p < endOffset && buffer[p] != '\n') p++
            tokenEnd = p
            tokenType = if (isDoc) RustTokenTypes.DOC_COMMENT else RustTokenTypes.COMMENT
            return
        }

        // Block comment (nested)
        if (c == '/' && pos + 1 < endOffset && buffer[pos + 1] == '*') {
            val isDoc = pos + 2 < endOffset && (buffer[pos + 2] == '*' || buffer[pos + 2] == '!')
            var depth = 1
            var p = pos + 2
            while (p < endOffset && depth > 0) {
                if (buffer[p] == '/' && p + 1 < endOffset && buffer[p + 1] == '*') {
                    depth++
                    p += 2
                } else if (buffer[p] == '*' && p + 1 < endOffset && buffer[p + 1] == '/') {
                    depth--
                    p += 2
                } else {
                    p++
                }
            }
            tokenEnd = p
            tokenType = if (isDoc) RustTokenTypes.DOC_COMMENT else RustTokenTypes.COMMENT
            return
        }

        // Attribute prefix #[ or #![
        if (c == '#' && ((pos + 1 < endOffset && buffer[pos + 1] == '[') ||
                (pos + 2 < endOffset && buffer[pos + 1] == '!' && buffer[pos + 2] == '['))
        ) {
            var p = pos + if (buffer[pos + 1] == '!') 2 else 1
            var depth = 0
            while (p < endOffset) {
                val ch = buffer[p]
                if (ch == '[') depth++
                else if (ch == ']') {
                    depth--
                    p++
                    if (depth <= 0) break
                    continue
                } else if (ch == '\n' && depth == 0) {
                    break
                }
                p++
            }
            tokenEnd = p
            tokenType = RustTokenTypes.ATTRIBUTE
            return
        }

        // Raw strings r"..." or r#"..."# (and br#"..."# / cr#"..."#)
        rawStringEnd(pos)?.let { end ->
            tokenEnd = end
            tokenType = RustTokenTypes.STRING
            return
        }

        // Regular or byte string "..."
        if (c == '"' || ((c == 'b' || c == 'c') && pos + 1 < endOffset && buffer[pos + 1] == '"')) {
            var p = if (c == '"') pos + 1 else pos + 2
            while (p < endOffset) {
                val ch = buffer[p]
                if (ch == '\\' && p + 1 < endOffset) {
                    p += 2
                } else if (ch == '"') {
                    p++
                    break
                } else {
                    p++
                }
            }
            tokenEnd = p
            tokenType = RustTokenTypes.STRING
            return
        }

        // Char literal '...' or Lifetime 'a
        if (c == '\'') {
            if (isCharLiteral(pos)) {
                var p = pos + 1
                while (p < endOffset) {
                    if (buffer[p] == '\\' && p + 1 < endOffset) p += 2
                    else if (buffer[p] == '\'') {
                        p++
                        break
                    } else p++
                }
                tokenEnd = p
                tokenType = RustTokenTypes.STRING
                return
            } else if (pos + 1 < endOffset && isIdentStart(buffer[pos + 1])) {
                var p = pos + 2
                while (p < endOffset && isIdentPart(buffer[p])) p++
                tokenEnd = p
                tokenType = RustTokenTypes.LIFETIME
                return
            }
        }

        // Numbers
        if (c.isDigit()) {
            var p = pos + 1
            while (p < endOffset) {
                val ch = buffer[p]
                if (ch.isLetterOrDigit() || ch == '_' ||
                    (ch == '.' && p + 1 < endOffset && buffer[p + 1].isDigit())
                ) {
                    p++
                } else {
                    break
                }
            }
            tokenEnd = p
            tokenType = RustTokenTypes.NUMBER
            return
        }

        // Identifiers, keywords, macros (ident!), PascalCase types
        if (isIdentStart(c)) {
            var p = pos + 1
            while (p < endOffset && isIdentPart(buffer[p])) p++
            val word = buffer.subSequence(pos, p).toString()
            if (p < endOffset && buffer[p] == '!' && (p + 1 >= endOffset || buffer[p + 1] != '=')) {
                tokenEnd = p + 1
                tokenType = RustTokenTypes.MACRO
                return
            }
            tokenEnd = p
            tokenType = when {
                word in controlKeywords -> RustTokenTypes.CONTROL_KEYWORD
                word in declKeywords -> RustTokenTypes.KEYWORD
                word[0].isUpperCase() && word.any { it.isLowerCase() } -> RustTokenTypes.TYPE_NAME
                else -> RustTokenTypes.IDENTIFIER
            }
            return
        }

        // Delimiters & operators
        tokenEnd = pos + 1
        tokenType = when (c) {
            '{' -> RustTokenTypes.LBRACE
            '}' -> RustTokenTypes.RBRACE
            '[' -> RustTokenTypes.LBRACKET
            ']' -> RustTokenTypes.RBRACKET
            '(' -> RustTokenTypes.LPAREN
            ')' -> RustTokenTypes.RPAREN
            ';' -> RustTokenTypes.SEMICOLON
            '+', '-', '*', '/', '%', '=', '!', '<', '>', '&', '|', '^', ':', '.', ',', '?', '@' ->
                RustTokenTypes.OPERATOR
            else -> RustTokenTypes.IDENTIFIER
        }
    }

    private fun rawStringEnd(pos: Int): Int? {
        var p = pos
        if (buffer[p] == 'b' || buffer[p] == 'c') p++
        if (p >= endOffset || buffer[p] != 'r') return null
        p++
        var hashes = 0
        while (p < endOffset && buffer[p] == '#') {
            hashes++
            p++
        }
        if (p >= endOffset || buffer[p] != '"') return null
        p++
        while (p < endOffset) {
            if (buffer[p] == '"') {
                var matched = 0
                while (matched < hashes && p + 1 + matched < endOffset && buffer[p + 1 + matched] == '#') {
                    matched++
                }
                if (matched == hashes) {
                    return p + 1 + hashes
                }
            }
            p++
        }
        return endOffset
    }

    private fun isCharLiteral(pos: Int): Boolean {
        if (pos + 2 >= endOffset) return false
        if (buffer[pos + 1] == '\\') {
            var p = pos + 2
            while (p < endOffset && p < pos + 10 && buffer[p] != '\n') {
                if (buffer[p] == '\'') return true
                p++
            }
            return false
        }
        return pos + 2 < endOffset && buffer[pos + 2] == '\'' && buffer[pos + 1] != '\''
    }

    private fun isIdentStart(c: Char): Boolean = c == '_' || c.isLetter()
    private fun isIdentPart(c: Char): Boolean = c == '_' || c.isLetterOrDigit()
}

class RustSyntaxHighlighter : SyntaxHighlighterBase() {
    override fun getHighlightingLexer(): Lexer = RustLexer()

    override fun getTokenHighlights(tokenType: IElementType): Array<TextAttributesKey> = when (tokenType) {
        RustTokenTypes.KEYWORD -> pack(RustHighlightKeys.KEYWORD)
        RustTokenTypes.CONTROL_KEYWORD -> pack(RustHighlightKeys.CONTROL_KEYWORD)
        RustTokenTypes.STRING -> pack(RustHighlightKeys.STRING)
        RustTokenTypes.NUMBER -> pack(RustHighlightKeys.NUMBER)
        RustTokenTypes.COMMENT -> pack(RustHighlightKeys.COMMENT)
        RustTokenTypes.DOC_COMMENT -> pack(RustHighlightKeys.DOC_COMMENT)
        RustTokenTypes.MACRO -> pack(RustHighlightKeys.MACRO)
        RustTokenTypes.ATTRIBUTE -> pack(RustHighlightKeys.ATTRIBUTE)
        RustTokenTypes.LIFETIME -> pack(RustHighlightKeys.LIFETIME)
        RustTokenTypes.TYPE_NAME -> pack(RustHighlightKeys.TYPE_NAME)
        RustTokenTypes.OPERATOR -> pack(RustHighlightKeys.OPERATOR)
        RustTokenTypes.LBRACE, RustTokenTypes.RBRACE -> pack(RustHighlightKeys.BRACES)
        RustTokenTypes.LBRACKET, RustTokenTypes.RBRACKET -> pack(RustHighlightKeys.BRACKETS)
        RustTokenTypes.LPAREN, RustTokenTypes.RPAREN -> pack(RustHighlightKeys.PARENTHESES)
        RustTokenTypes.SEMICOLON -> pack(RustHighlightKeys.SEMICOLON)
        RustTokenTypes.IDENTIFIER -> pack(RustHighlightKeys.IDENTIFIER)
        else -> EMPTY
    }
}

class RustSyntaxHighlighterFactory : SyntaxHighlighterFactory() {
    override fun getSyntaxHighlighter(project: Project?, virtualFile: VirtualFile?): SyntaxHighlighter =
        RustSyntaxHighlighter()
}

class RustBraceMatcher : PairedBraceMatcher {
    private val pairs = arrayOf(
        BracePair(RustTokenTypes.LBRACE, RustTokenTypes.RBRACE, true),
        BracePair(RustTokenTypes.LBRACKET, RustTokenTypes.RBRACKET, false),
        BracePair(RustTokenTypes.LPAREN, RustTokenTypes.RPAREN, false)
    )

    override fun getPairs(): Array<BracePair> = pairs
    override fun isPairedBracesAllowedBeforeType(lbraceType: IElementType, contextType: IElementType?): Boolean = true
    override fun getCodeConstructStart(file: PsiFile, openingBraceOffset: Int): Int = openingBraceOffset
}

class RustCommenter : Commenter {
    override fun getLineCommentPrefix(): String = "//"
    override fun getBlockCommentPrefix(): String = "/*"
    override fun getBlockCommentSuffix(): String = "*/"
    override fun getCommentedBlockCommentPrefix(): String? = null
    override fun getCommentedBlockCommentSuffix(): String? = null
}

class RustPsiFile(viewProvider: FileViewProvider) : PsiFileBase(viewProvider, RustLanguage) {
    override fun getFileType() = RustFileType.INSTANCE
    override fun toString(): String = "Rust File"
}

class RustParserDefinition : ParserDefinition {
    companion object {
        val FILE = IFileElementType(RustLanguage)
        val COMMENTS = TokenSet.create(RustTokenTypes.COMMENT, RustTokenTypes.DOC_COMMENT)
        val STRINGS = TokenSet.create(RustTokenTypes.STRING)
    }

    override fun createLexer(project: Project?): Lexer = RustLexer()
    override fun createParser(project: Project?): PsiParser = PsiParser { root, builder: PsiBuilder ->
        val mark = builder.mark()
        while (!builder.eof()) {
            builder.advanceLexer()
        }
        mark.done(root)
        builder.treeBuilt
    }

    override fun getFileNodeType(): IFileElementType = FILE
    override fun getCommentTokens(): TokenSet = COMMENTS
    override fun getStringLiteralElements(): TokenSet = STRINGS
    override fun createElement(node: ASTNode): PsiElement = ASTWrapperPsiElement(node)
    override fun createFile(viewProvider: FileViewProvider): PsiFile = RustPsiFile(viewProvider)
}

class RustColorSettingsPage : ColorSettingsPage {
    private val descriptors = arrayOf(
        AttributesDescriptor("Keyword", RustHighlightKeys.KEYWORD),
        AttributesDescriptor("Control flow keyword", RustHighlightKeys.CONTROL_KEYWORD),
        AttributesDescriptor("String", RustHighlightKeys.STRING),
        AttributesDescriptor("Number", RustHighlightKeys.NUMBER),
        AttributesDescriptor("Line / Block comment", RustHighlightKeys.COMMENT),
        AttributesDescriptor("Doc comment", RustHighlightKeys.DOC_COMMENT),
        AttributesDescriptor("Function declaration", RustHighlightKeys.FUNCTION_DECL),
        AttributesDescriptor("Function / Method call", RustHighlightKeys.FUNCTION_CALL),
        AttributesDescriptor("Struct / Enum / Type", RustHighlightKeys.TYPE_NAME),
        AttributesDescriptor("Trait / Interface", RustHighlightKeys.TRAIT_NAME),
        AttributesDescriptor("Type parameter", RustHighlightKeys.TYPE_PARAM),
        AttributesDescriptor("Macro", RustHighlightKeys.MACRO),
        AttributesDescriptor("Attribute", RustHighlightKeys.ATTRIBUTE),
        AttributesDescriptor("Lifetime", RustHighlightKeys.LIFETIME),
        AttributesDescriptor("Enum variant", RustHighlightKeys.ENUM_VARIANT),
        AttributesDescriptor("Field / Property", RustHighlightKeys.FIELD),
        AttributesDescriptor("Parameter", RustHighlightKeys.PARAMETER),
        AttributesDescriptor("Mutable variable", RustHighlightKeys.MUTABLE_VAR),
        AttributesDescriptor("Module / Namespace", RustHighlightKeys.NAMESPACE)
    )

    override fun getIcon(): Icon = RustFileType.INSTANCE.icon
    override fun getHighlighter(): SyntaxHighlighter = RustSyntaxHighlighter()
    override fun getDemoText(): String = """
        /// Doc comment for sample module
        #[derive(Debug, Clone)]
        pub struct Config<'a, T: Clone> {
            pub name: &'a str,
            pub items: Vec<T>,
        }

        pub fn run_task<T: Clone>(cfg: &Config<'_, T>) -> usize {
            // Regular line comment
            let mut count = cfg.items.len();
            if count > 0 {
                println!("Running {} with {}", cfg.name, count);
                return count;
            }
            0
        }
    """.trimIndent()

    override fun getAdditionalHighlightingTagToDescriptorMap(): MutableMap<String, TextAttributesKey>? = null
    override fun getAttributeDescriptors(): Array<AttributesDescriptor> = descriptors
    override fun getColorDescriptors(): Array<ColorDescriptor> = ColorDescriptor.EMPTY_ARRAY
    override fun getDisplayName(): String = "Rust (RustWhere)"
}
