package com.nearcord.sdk

import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException

/** One submitted text turn. Call blocking operations on workers, including steer and cancel.
 * A handle never addresses a later turn, even when the same chat is reused.
 */
class TurnHandle internal constructor(
    internal val owner: TransportSessionClient,
    val threadId: String,
    private val turn: TextTurn<String>,
) {
    val clientTurnId: String get() = turn.clientTurnId
    private val completion = CompletableFuture<String>()
    val isDone: Boolean get() = completion.isDone
    internal val active: Boolean get() = !isDone && !turn.task.isDone && !turn.cancellation.isRequested

    internal fun consume(read: () -> String) {
        // Drain callbacks immediately, even when the app never calls result().
        kotlin.concurrent.thread(isDaemon = true, name = "Nearcord turn events") {
            try {
                completion.complete(read())
            } catch (e: Exception) {
                completion.completeExceptionally(e)
            }
        }
    }

    /** Repeated calls return the same authoritative terminal reply. */
    @Throws(NearcordException::class)
    fun result(): String =
        try {
            completion.get()
        } catch (e: ExecutionException) {
            throw (e.cause as? NearcordException ?: NearcordException("Failed to receive a response from the computer."))
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            throw NearcordException("Interrupted while waiting for the turn result.")
        }

    internal fun observe(callback: (String?, Throwable?) -> Unit): AutoCloseable {
        val observation = completion.whenComplete { reply, error -> callback(reply, error) }
        return AutoCloseable { observation.cancel(false) }
    }

    @JvmOverloads
    @Throws(NearcordException::class)
    fun steer(
        text: String?,
        attachments: List<Attachment> = emptyList(),
        inputItems: List<CodexInputItem> = emptyList(),
    ) = owner.steerTurn(threadId, text, attachments, inputItems, turn.cancellation)

    fun cancel() = owner.cancelCurrentTurn(turn.cancellation)
}
