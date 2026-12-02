// The host.call contract on the Kotlin side: the same schemas TS validates against
// (packages/contracts/schemas), and a validator for the native seam's JVM tests. Plain JVM, no Android.
plugins {
    alias(libs.plugins.kotlin.jvm)
}

kotlin { jvmToolchain(17) }

sourceSets {
    main { resources.srcDir(rootProject.projectDir.resolve("../packages/contracts/schemas")) }
}

dependencies {
    testImplementation(libs.junit)
}
