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
        versionCode = 3
        versionName = "0.3.0"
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
