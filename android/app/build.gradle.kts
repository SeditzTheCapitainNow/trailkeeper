import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.trailkeeper.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.trailkeeper.app"
        minSdk = 26
        targetSdk = 34 // 34 keeps the classic status bar (35 forces edge-to-edge)
        versionCode = 100 // major*10000 + minor*100 + patch
        versionName = "0.1.0"
    }

    // Signing: your own keystore when it's present (android/app/trailkeeper.keystore plus
    // android/keystore.properties, neither of which is in git), so every build installs over
    // the previous one without losing app data. Without them, builds use Android's standard
    // debug key, which is fine for trying the app out.
    val keystoreFile = file("trailkeeper.keystore")
    val keystoreProps = Properties().apply {
        val f = rootProject.file("keystore.properties")
        if (f.exists()) f.inputStream().use { load(it) }
    }
    val hasPersonalKey = keystoreFile.exists() && keystoreProps.getProperty("storePassword") != null
    signingConfigs {
        if (hasPersonalKey) {
            create("personal") {
                storeFile = keystoreFile
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias", "trailkeeper")
                keyPassword = keystoreProps.getProperty("keyPassword", keystoreProps.getProperty("storePassword"))
            }
        }
    }

    buildTypes {
        debug {
            if (hasPersonalKey) signingConfig = signingConfigs.getByName("personal")
        }
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName(if (hasPersonalKey) "personal" else "debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.webkit:webkit:1.12.1")
    // Garmin Connect IQ Mobile SDK: talks to the TrailKeeper watch app through Garmin Connect
    implementation("com.garmin.connectiq:ciq-companion-app-sdk:2.4.0@aar")
}
