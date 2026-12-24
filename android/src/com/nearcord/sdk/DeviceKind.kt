package com.nearcord.sdk

import android.content.Context
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Build
import android.telephony.TelephonyManager

internal enum class DeviceKind(
    val wireName: String,
) {
    TV("tv"),
    PHONE("phone"),
    TABLET("tablet"),
    ;

    companion object {
        fun current(context: Context): DeviceKind? {
            val config = context.resources.configuration
            val hardware = context.packageManager

            @Suppress("DEPRECATION")
            val voiceCapable =
                if (Build.VERSION.SDK_INT >= 33) {
                    hardware.hasSystemFeature(PackageManager.FEATURE_TELEPHONY_CALLING)
                } else {
                    hardware.hasSystemFeature(PackageManager.FEATURE_TELEPHONY) &&
                        (context.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager)?.isVoiceCapable ==
                        true
                }
            return fromConfiguration(
                config.uiMode and Configuration.UI_MODE_TYPE_MASK,
                hardware.hasSystemFeature(PackageManager.FEATURE_LEANBACK_ONLY),
                hardware.hasSystemFeature(PackageManager.FEATURE_PC),
                hardware.hasSystemFeature(PackageManager.FEATURE_TOUCHSCREEN),
                voiceCapable,
                config.smallestScreenWidthDp,
            )
        }

        fun fromConfiguration(
            uiMode: Int,
            tvOnly: Boolean,
            pc: Boolean,
            touch: Boolean,
            voice: Boolean,
            smallestWidthDp: Int,
        ): DeviceKind? =
            when {
                tvOnly || uiMode == Configuration.UI_MODE_TYPE_TELEVISION -> TV
                uiMode != Configuration.UI_MODE_TYPE_NORMAL || pc || !touch -> null
                voice && smallestWidthDp in 1..599 -> PHONE
                !voice && smallestWidthDp >= 600 -> TABLET
                else -> null
            }
    }
}
