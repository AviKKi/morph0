import com.android.build.api.variant.ApplicationAndroidComponentsExtension
import javax.inject.Inject

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
}

// Everything NSH comes from the pin in third_party/nsh/VERSION, fetched/built into .cache/ by scripts/.
val repoRoot: File = rootProject.projectDir.parentFile
val nshTag: String = File(repoRoot, "third_party/nsh/VERSION").readText().trim().split(" ")[0]
val nshAar = File(repoRoot, ".cache/nsh-aar/$nshTag/nsh.aar")
val compilerJniLibs = File(repoRoot, ".cache/compiler/current/jniLibs")

if (!nshAar.isFile) {
    throw GradleException("NSH runtime missing: run scripts/fetch-nsh-aar.sh (expected $nshAar)")
}

android {
    namespace = "dev.morph0.shell"
    compileSdk = libs.versions.compileSdk.get().toInt()
    defaultConfig {
        applicationId = "dev.morph0"
        minSdk = libs.versions.minSdk.get().toInt()
        targetSdk = libs.versions.targetSdk.get().toInt()
        versionCode = 1
        versionName = "0.0.1"
        // nsh.aar ships arm64 only in practice for Morph0 (Pixel 8 emulator, mid-range phones).
        ndk { abiFilters += "arm64-v8a" }
        // The platform's own JUnit 3 runner: no AndroidX (src/androidTest, Android's SQLite and file checks on a device).
        testInstrumentationRunner = "android.test.InstrumentationTestRunner"
    }
    useLibrary("android.test.runner")
    useLibrary("android.test.base")
    buildFeatures { buildConfig = true }
    buildTypes {
        release {
            isMinifyEnabled = false
            // Personal sideloaded app: signed with the debug key.
            signingConfig = signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin { jvmToolchain(17) }

dependencies {
    implementation(files(nshAar))
    implementation(project(":runtime"))
    implementation(project(":bridge"))
    implementation(project(":tokenstore"))
    testImplementation(libs.junit)
    // org.json for JVM tests: Android ships it (AttachmentStore's ref.json), the unit-test android.jar only stubs it.
    testImplementation(libs.orgjson)
    testImplementation(project(":contracts"))
    testImplementation(libs.sqlite.jdbc)
}

/** Prebuilds the Host UI (host/, TSX) with the pinned NSH CLI into assets/host/. */
abstract class BuildHostBundle @Inject constructor(private val exec: ExecOperations) : DefaultTask() {
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val sources: ConfigurableFileCollection

    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val script: RegularFileProperty

    /** The NSH pin and the CLI launcher: a new pin must rebuild the bundle. */
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val toolchain: ConfigurableFileCollection

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @TaskAction
    fun build() {
        val out = outputDir.get().dir("host").asFile
        out.deleteRecursively()
        exec.exec { commandLine(script.get().asFile.path, out.path) }
    }
}

val buildHostBundle = tasks.register<BuildHostBundle>("buildHostBundle") {
    sources.from(fileTree(File(repoRoot, "host")) {
        include("**/*.ts", "**/*.tsx", "nsh.json", "theme.json")
        exclude(".nsh/**", "node_modules/**", "**/*.test.ts", "**/*.test.tsx")
    })
    // The workspace packages the Host bundles (@morph0/auth, @morph0/contracts, …).
    sources.from(fileTree(File(repoRoot, "packages")) {
        // *.js: vendored ES modules the Host imports (packages/turn-runner/pi/pi.bundle.js).
        include("**/*.ts", "**/*.tsx", "**/*.json", "**/*.js")
        exclude("**/.nsh/**", "**/node_modules/**", "**/test/**", "**/*.test.ts", "**/*.test.tsx")
    })
    script.set(File(repoRoot, "scripts/build-host.sh"))
    toolchain.from(File(repoRoot, "third_party/nsh/VERSION"), File(repoRoot, "scripts/nsh"), File(repoRoot, "scripts/lib.sh"))
}

/** The APK must carry the on-device compiler; scripts/build-compiler.sh makes it. */
val checkCompilerSo = tasks.register("checkCompilerSo") {
    val so = File(compilerJniLibs, "arm64-v8a/libmorph0_compiler.so")
    doLast {
        if (!so.isFile) throw GradleException("on-device compiler missing: run scripts/build-compiler.sh (expected $so)")
    }
}

extensions.configure<ApplicationAndroidComponentsExtension> {
    onVariants { variant ->
        variant.sources.assets?.addGeneratedSourceDirectory(buildHostBundle, BuildHostBundle::outputDir)
        variant.sources.jniLibs?.addStaticSourceDirectory(compilerJniLibs.path)
    }
}

tasks.configureEach {
    if (name.startsWith("merge") && name.endsWith("JniLibFolders")) dependsOn(checkCompilerSo)
}
