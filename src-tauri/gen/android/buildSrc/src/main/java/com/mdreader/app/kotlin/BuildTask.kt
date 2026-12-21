import java.io.File
import org.apache.tools.ant.taskdefs.condition.Os
import org.gradle.api.DefaultTask
import org.gradle.api.GradleException
import org.gradle.api.logging.LogLevel
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.TaskAction
import javax.inject.Inject
import org.gradle.process.ExecOperations

abstract class BuildTask : DefaultTask() {
    @get:Inject
    abstract val execOperations: ExecOperations

    @Input
    var rootDirRel: String? = null
    @Input
    var projectDir: String? = null
    @Input
    var target: String? = null
    @Input
    var release: Boolean? = null

    @TaskAction
    fun assemble() {
        val executable = """C:\Program Files\nodejs\node""";
        try {
            runTauriCli(executable)
        } catch (e: Exception) {
            if (Os.isFamily(Os.FAMILY_WINDOWS)) {
                // Try different Windows-specific extensions
                val fallbacks = listOf(
                    "$executable.exe",
                    "$executable.cmd",
                    "$executable.bat",
                )

                var lastException: Exception = e
                for (fallback in fallbacks) {
                    try {
                        runTauriCli(fallback)
                        return
                    } catch (fallbackException: Exception) {
                        lastException = fallbackException
                    }
                }
                throw lastException
            } else {
                throw e;
            }
        }
    }

    fun runTauriCli(executable: String) {
        val rootDirRel = rootDirRel ?: throw GradleException("rootDirRel cannot be null")
        val target = target ?: throw GradleException("target cannot be null")
        val release = release ?: throw GradleException("release cannot be null")
        // v3.2：模板默认写的是裸 `tauri`。那要求 cwd（= src-tauri）里存在一个名叫
        // `tauri` 的可执行模块 —— 而本项目是把 CLI 装在仓库根的 node_modules 里、
        // 用 `node node_modules/@tauri-apps/cli/tauri.js` 调的，于是 node 报
        // 「Cannot find module 'D:\Projects\md-reader\src-tauri\tauri'」。
        // 这里改成按相对路径解析 CLI 入口：repo 根 = projectDir/rootDirRel 的上一级，
        // 不写死任何绝对路径，换机器也不失效。
        val repoRoot = File(projectDir, rootDirRel).canonicalFile.parentFile
        val cliEntry = File(repoRoot, "node_modules/@tauri-apps/cli/tauri.js")
        if (!cliEntry.isFile) {
            throw GradleException("找不到 Tauri CLI 入口：${cliEntry.absolutePath}（先在仓库根跑 npm install）")
        }
        val args = listOf(cliEntry.absolutePath, "android", "android-studio-script");

        execOperations.exec {
            workingDir(File(projectDir, rootDirRel))
            executable(executable)
            args(args)
            if (logger.isEnabled(LogLevel.DEBUG)) {
                args("-vv")
            } else if (logger.isEnabled(LogLevel.INFO)) {
                args("-v")
            }
            if (release) {
                args("--release")
            }
            args(listOf("--target", target))
        }.assertNormalExitValue()
    }
}