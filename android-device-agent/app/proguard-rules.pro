# Keep Android DeviceAdminReceiver, Service, and Activity entry points for OS reflection
-keep class com.korapay.paygo.dpc.PaygoDeviceAdminReceiver { *; }
-keep class com.korapay.paygo.dpc.OfflineLeaseWatchdogService { *; }
-keep class com.korapay.paygo.dpc.BootAndClockReceiver { *; }
-keep class com.korapay.paygo.dpc.LockScreenActivity { *; }

# Strip debug logging in release builds to harden against reverse engineering
-assumenosideeffects class android.util.Log {
    public static boolean isLoggable(java.lang.String, int);
    public static int v(...);
    public static int d(...);
    public static int i(...);
}
