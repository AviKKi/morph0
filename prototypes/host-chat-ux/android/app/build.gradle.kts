// PROTOTYPE (issue #9): a throwaway Android shell for the Host/chat UX prototype. Never merged.
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.morph0.proto.hostchat"
    compileSdk = 36
    defaultConfig {
        applicationId = "dev.morph0.proto.hostchat"
        minSdk = 26
        targetSdk = 36
        ndk { abiFilters += "arm64-v8a" } // prototype: Pixel 8 arm64 emulator only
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
    // NSH v0.7.2 release AAR (nsh-embed-android.zip); fetched by ../run.sh, not committed (77 MB).
    implementation(files("libs/nsh.aar"))
}
