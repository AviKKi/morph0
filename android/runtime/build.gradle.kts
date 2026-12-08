plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.android)
}

// The Python execution runtime (native/execution, Morph0_Harness_Expansion_Spec.md §4): libmorph0_execution.so
// and the guest assets (python.cwasm, the stdlib zip, manifest.json), built into .cache/ by
// scripts/build-execution.sh. A library's jniLibs and assets merge into the app, so android/app needs nothing.
val repoRoot: File = rootProject.projectDir.parentFile
val execution = File(repoRoot, ".cache/execution/current")

android {
    namespace = "dev.morph0.runtime"
    compileSdk = libs.versions.compileSdk.get().toInt()
    defaultConfig {
        minSdk = libs.versions.minSdk.get().toInt()
        // The platform's own JUnit 3 runner: no AndroidX (src/androidTest, the JNI smoke on a device).
        testInstrumentationRunner = "android.test.InstrumentationTestRunner"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    useLibrary("android.test.runner")
    useLibrary("android.test.base")
    sourceSets {
        getByName("main") {
            jniLibs.srcDir(File(execution, "jniLibs"))
            // AGP's default asset compression stays on: python.cwasm 21.4 → 7.7 MB, the stdlib zip 10.5 → 4.5 MB (debug APK).
            assets.srcDir(File(execution, "assets"))
        }
    }
}

kotlin { jvmToolchain(17) }

dependencies {
    testImplementation(libs.junit)
    testImplementation(libs.orgjson)
    testImplementation(project(":contracts"))
}

/** The APK must carry the Python runtime; scripts/build-execution.sh makes it. */
val checkExecutionAssets = tasks.register("checkExecutionAssets") {
    val so = File(execution, "jniLibs/arm64-v8a/libmorph0_execution.so")
    val manifest = File(execution, "assets/python/manifest.json")
    doLast {
        for (f in listOf(so, manifest)) {
            if (!f.isFile) throw GradleException("Python runtime missing: run scripts/build-execution.sh (expected $f)")
        }
    }
}

tasks.configureEach {
    if (name.startsWith("merge") && (name.endsWith("JniLibFolders") || name.endsWith("Assets"))) dependsOn(checkExecutionAssets)
}
