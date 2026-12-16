plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.homestream.tv"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.homestream.tv"
        minSdk = 21      // 1st-gen Fire Stick = Fire OS 5 (Android 5.1, SDK 22)
        // targetSdk 30 (Android 11) for max compatibility with cheap Android TV
        // boxes (HY300 projectors) whose installers reject very new targetSdk.
        targetSdk = 30
        // Bump every rebuild — Android silently rejects installs with a
        // versionCode equal to the installed one, leaving the old auto-detect.
        versionCode = 21
        versionName = "1.21"
        // HY300 / Fire TV are ARM. Dropping x86 ABIs halves the APK (~45 MB),
        // which avoids "problem parsing the package" on low-RAM devices.
        ndk { abiFilters += listOf("armeabi-v7a", "arm64-v8a") }
    }
    buildTypes { release { isMinifyEnabled = false } }
    packagingOptions {
        // Legacy native-lib packaging works on older installers that can't
        // handle uncompressed, page-aligned .so files from AGP 8.
        jniLibs { useLegacyPackaging = true }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("org.jetbrains.kotlin:kotlin-stdlib:1.9.24")
    implementation("org.videolan.android:libvlc-all:3.6.2")
}
