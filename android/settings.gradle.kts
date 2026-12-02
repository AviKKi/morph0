pluginManagement {
    repositories { google(); mavenCentral(); gradlePluginPortal() }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories { google(); mavenCentral() }
}
rootProject.name = "morph0"

// android-shell: Activity, manifest, foreground service, host.call router.
include(":app")
// Mini App views, console/crash capture, run_draft, and the JNI side of the on-device compiler.
include(":runtime")
// morph0.* Bridge handlers, localStorage/fetch, consent store.
include(":bridge")
// Host-only, Keystore-encrypted token store.
include(":tokenstore")
// The host.call schemas (packages/contracts) and their validator, for every module's JVM tests.
include(":contracts")
