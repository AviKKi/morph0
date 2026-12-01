plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.morph0.spike"
    compileSdk = 36
    defaultConfig {
        applicationId = "dev.morph0.spike.multifile"
        minSdk = 26
        targetSdk = 36
        ndk { abiFilters += "arm64-v8a" } // spike: Pixel 8 emulator only
    }
    buildTypes {
        release {
            isMinifyEnabled = false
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
    // NSH v0.7.2 release AAR (nsh-embed-android.zip); fetched by ../build.sh, not committed (77 MB).
    implementation(files("libs/nsh.aar"))
}
