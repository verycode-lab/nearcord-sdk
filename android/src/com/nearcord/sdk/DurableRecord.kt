package com.nearcord.sdk

import android.system.Os
import android.system.OsConstants
import java.io.DataInputStream
import java.io.File
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.BasicFileAttributes
import java.nio.file.attribute.PosixFilePermissions
import java.security.MessageDigest

/** Caller holds the installation file lock. The commit selects one exact byte string.
 * It detects interrupted writes. Authentication of sealed records still requires Keystore. */
internal class DurableRecord(
    file: File,
) {
    private val path = file.toPath()
    private val directory = path.parent
    private val pending = path.resolveSibling(file.name + ".pending")
    private val commit = path.resolveSibling(file.name + ".commit")
    private val receipt = path.resolveSibling(file.name + ".commit.recovery")
    private val replica = path.resolveSibling(file.name + ".recovery")

    class Damaged : Exception()

    private fun flushDirectory() {
        if (System.getProperty("java.vm.name") == "Dalvik") {
            val fd = Os.open(directory.toString(), OsConstants.O_RDONLY or OsConstants.O_CLOEXEC, 0)
            try {
                require(OsConstants.S_ISDIR(Os.fstat(fd).st_mode))
                Os.fsync(fd)
            } finally {
                Os.close(fd)
            }
        } else {
            FileChannel.open(directory, StandardOpenOption.READ).use { it.force(true) }
        }
    }

    private fun replace(
        target: Path,
        bytes: ByteArray,
    ) {
        val temp = Files.createTempFile(directory, "nearcord-", ".tmp", ownerOnly)
        try {
            temp.toFile().outputStream().use { out ->
                out.write(bytes)
                out.fd.sync()
            }
            Files.move(temp, target, ATOMIC_MOVE, REPLACE_EXISTING)
            flushDirectory()
        } finally {
            Files.deleteIfExists(temp)
        }
    }

    private fun bytes(file: Path): ByteArray? {
        // Only ENOENT means absence. Permission and I/O errors must never rotate a key.
        val attrs =
            try {
                Files.readAttributes(file, BasicFileAttributes::class.java, NOFOLLOW_LINKS)
            } catch (
                _: NoSuchFileException,
            ) {
                return null
            }
        require(attrs.isRegularFile && attrs.size() in 0L..4096L)
        val data = ByteArray(attrs.size().toInt())
        DataInputStream(Files.newInputStream(file, NOFOLLOW_LINKS)).use {
            it.readFully(data)
            require(it.read() == -1)
        }
        return data
    }

    private fun digest(data: ByteArray) = MessageDigest.getInstance("SHA-256").digest(data)

    fun present(): Boolean {
        val marker = bytes(commit) ?: bytes(receipt)
        if (marker != null) return !marker.contentEquals(deleted)
        return listOf(path, replica).any { !Files.notExists(it, NOFOLLOW_LINKS) }
    }

    fun write(data: ByteArray) {
        require(data.size in 1..4096)
        val marker = digest(data)
        replace(pending, data)
        replace(commit, marker)
        replace(receipt, marker)
        replace(path, data)
        replace(replica, data)
        discard(pending)
    }

    private fun discard(vararg paths: Path) {
        var changed = false
        for (file in paths) if (Files.deleteIfExists(file)) changed = true
        if (changed) flushDirectory()
    }

    fun forget() {
        // A tombstone in either position beats any stale ciphertext. A later
        // pairing only becomes live once both markers have replaced it.
        replace(receipt, deleted)
        replace(commit, deleted)
        discard(path, replica, pending)
    }

    private fun selectMarker(
        head: ByteArray?,
        mirror: ByteArray?,
        stage: ByteArray?,
    ): ByteArray {
        val marker = head?.takeIf { it.size == 32 } ?: mirror?.takeIf { it.size == 32 } ?: throw Damaged()

        fun compatible(value: ByteArray?) =
            value == null ||
                (value.size <= marker.size && value.indices.all { marker[it] == value[it] })
        if (!compatible(head)) throw Damaged()
        // Only a staged write matching the primary commit disambiguates two
        // complete, different receipts. Never infer a commit from staging alone.
        val stagedCommit = stage != null && MessageDigest.isEqual(digest(stage), marker)
        if (!compatible(mirror) && !stagedCommit) throw Damaged()
        if (!marker.contentEquals(head) && stage != null && !stagedCommit) throw Damaged()
        return marker
    }

    fun <T> read(decode: (ByteArray) -> T): T? {
        val head = bytes(commit)
        val mirror = bytes(receipt)
        if (head.contentEquals(deleted) || mirror.contentEquals(deleted)) {
            if (!head.contentEquals(deleted)) replace(commit, deleted)
            if (!mirror.contentEquals(deleted)) replace(receipt, deleted)
            discard(path, replica, pending)
            return null
        }
        val main = bytes(path)
        val copy = bytes(replica)
        val stage = bytes(pending)
        try {
            if (head == null && mirror == null) {
                if (copy != null) throw Damaged()
                // Initial read of a single existing record: seal its receipt only after validation.
                if (main == null) return null
                return decode(main).also { write(main) }
            }
            val marker = selectMarker(head, mirror, stage)

            fun matches(value: ByteArray?) = value != null && MessageDigest.isEqual(digest(value), marker)
            val chosen =
                when {
                    matches(main) -> main!!

                    matches(stage) -> stage!!

                    // commit reached disk before the primary was replaced
                    matches(copy) && (main == null || main.size < copy!!.size) -> copy!!

                    else -> throw Damaged() // a conflicting full-length record is not a torn write
                }
            val decoded = decode(chosen)
            if (!marker.contentEquals(head)) replace(commit, marker)
            if (!marker.contentEquals(mirror)) replace(receipt, marker)
            if (!chosen.contentEquals(main)) replace(path, chosen)
            if (!chosen.contentEquals(copy)) replace(replica, chosen)
            if (stage != null) discard(pending)
            return decoded
        } finally {
            main?.fill(0)
            copy?.fill(0)
            stage?.fill(0)
        }
    }

    companion object {
        private val deleted = MessageDigest.getInstance("SHA-256").digest(byteArrayOf())
        val ownerOnly = PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------"))
    }
}
