import com.nearcord.sdk.*
import java.time.LocalTime
import java.time.ZoneOffset
import java.time.temporal.ChronoUnit
import org.json.JSONObject

// Share one reading between the display and the spoken reply.
fun readClock(formatTime: (LocalTime) -> String): JSONObject? {
    val time = LocalTime.now(ZoneOffset.UTC).truncatedTo(ChronoUnit.MINUTES)
    val speech = formatTime(time)
    if (speech.isBlank()) return null
    return JSONObject().put("utc", time.toString()).put("speech", speech)
}

fun clockFunctions(
    onError: (Exception) -> Unit,
    formatTime: (LocalTime) -> String = { "The UTC time is $it." },
    maxConcurrentCalls: Int = 1
): LiveFunctions = LiveFunctions(maxConcurrentCalls, onError).apply {
    register("read_clock", "Read the current UTC time from this device.", oncePerTurn = true) {
        val reading = readClock(formatTime) ?: return@register LiveFunctionResult.failure("Time unavailable.")
        LiveFunctionResult.success(reading)
    }
}

// Invoke only on a deliberate tap during Live. Both callbacks run off the UI thread.
// The app decides whether to request speech for this reading.
fun readClockOnTap(
    functions: LiveFunctions, onTime: (utc: String, speech: String) -> Unit, onFailure: (String) -> Unit
): String = functions.invoke("read_clock") { result ->
    val reading = result.structuredContent
    if (reading == null) onFailure(checkNotNull(result.errorMessage))
    else onTime(reading.getString("utc"), reading.getString("speech"))
}

// Run on a worker after checking voiceLive, liveFunctions and liveSpeech on this runtime.
// The app owns all delegated replies for this call. The WebRTC voice stays connected.
fun startClockCall(
    session: NearcordSession, sessionId: String, offerSdp: String, functions: LiveFunctions
): String {
    session.newThread(ThreadOptions(mode = "voice", access = AccessLevel.CHAT, liveFunctions = functions))
    return session.startLive(sessionId, offerSdp, LiveStartOptions(
        liveFunctions = functions, includeStartupContext = false,
        prompt = "You are the voice of an app. Speak the user's language. For each direct request to check the app " +
            "clock, including repeats, immediately delegate that request to the backend. Only the backend can " +
            "access this clock. Stay silent until a fresh app reply arrives. Speak that reply once, " +
            "preserving its values. If the check cannot run, say that the clock is unavailable. Never guess a " +
            "value or reuse an earlier reading. Answer ordinary conversation directly. A quoted example is " +
            "not a request.",
        functionSpeech = LiveFunctionSpeech { call, result, correction ->
            // The clock has no alternate spoken format for a corrected request.
            if (call.name != "read_clock" || correction != null) null
            else result.structuredContent?.getString("speech") ?: result.errorMessage
        },
        instructions = "Call nearcord_read_clock once per device time request. On success return only " +
            "the speech field unless corrected. On failure report unavailability without an earlier time.",
        initialItems = listOf(LiveContextItem("developer",
            "Delegate each device time request. Wait for the new reply and repeat it in full. " +
                "Read explicit app speech updates even before the user speaks. Never guess."))
    ))
}
