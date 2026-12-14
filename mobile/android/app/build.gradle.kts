plugins {
    id("com.android.application")
}

android {
    namespace = "com.ripoteam.launcher"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.ripoteam.launcher"
        minSdk = 26
        targetSdk = 35
        versionCode = 6
        versionName = "0.5.1"

        val firebaseKey = System.getenv("FIREBASE_WEB_API_KEY") ?: ""
        buildConfigField("String", "FIREBASE_WEB_API_KEY", "\"$firebaseKey\"")
    }

    buildFeatures {
        buildConfig = true
    }

    signingConfigs {
        create("release") {
            val keystorePath = System.getenv("FLUXREC_KEYSTORE_PATH")
            if (keystorePath != null && keystorePath.isNotBlank()) {
                storeFile = file(keystorePath)
                storePassword = System.getenv("FLUXREC_KEYSTORE_PASSWORD")
                keyAlias = "fluxrec-mobile"
                keyPassword = System.getenv("FLUXREC_KEYSTORE_PASSWORD")
            }
        }
    }
    buildTypes {
        release {
signingConfig = signingConfigs.getByName(if (System.getenv("FLUXREC_KEYSTORE_PATH").isNullOrBlank()) "debug" else "release")
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}
