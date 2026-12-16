package com.getinfinitary.app

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.getinfinitary.kit.PhoneCallAudio
import com.getinfinitary.kit.PhoneContract
import com.getinfinitary.kit.PhoneError
import com.getinfinitary.kit.PhoneSpeechGate
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.withContext
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * The phone's microphone and loudspeaker for a call with the first mate (docs/live-voice.md, "From a phone"), opened as a
 * voice call, so the phone's own echo canceller keeps the first mate's voice on the loudspeaker out of the microphone.
 * Opening and closing take a moment, so both run on one thread off the main one, in the order they were asked.
 */
class PhoneCallSound(context: Context, private val ask: suspend () -> Boolean) : PhoneCallAudio {
    private val manager = context.applicationContext.getSystemService(AudioManager::class.java)
    private val main = Handler(Looper.getMainLooper())
    private var open: OpenSound? = null
    /** When what has been queued so far has played out, on the clock that runs since the phone started. */
    private var playedOutAt = 0L

    override suspend fun allowed(): Boolean = ask()

    override suspend fun start(hear: (FloatArray) -> Unit, lost: () -> Unit) {
        val sound = OpenSound(manager, main, hear, lost)
        try { withContext(opener) { sound.open() } } catch (error: Throwable) {
            // A cancelled wait too: the microphone may have opened by then.
            opener.executor.execute(sound::close)
            throw error
        }
        open = sound
    }

    override fun play(pcm: ByteArray) {
        val length = pcm.size / 2 * 1000L / PhoneContract.callAudioOutRate
        playedOutAt = maxOf(playedOutAt, SystemClock.elapsedRealtime()) + length
        open?.play(pcm)
    }

    override fun cut() { playedOutAt = 0; open?.cut() }

    override fun stop() {
        playedOutAt = 0
        val sound = open ?: return
        open = null
        sound.silence()
        opener.executor.execute(sound::close)
    }

    override val speaking: Boolean get() = SystemClock.elapsedRealtime() < playedOutAt
    override val level: Double get() = open?.level ?: 0.0

    private companion object {
        /** One for the app: a call started right after another ends opens its sound after that one has closed. */
        val opener = Executors.newSingleThreadExecutor { Thread(it, "call sound") }.asCoroutineDispatcher()
    }
}

private class OpenSound(private val manager: AudioManager, private val main: Handler, private val hear: (FloatArray) -> Unit, private val lost: () -> Unit) {
    @Volatile var level = 0.0; private set
    @Volatile private var over = false
    private val queue = LinkedBlockingQueue<ByteArray>()
    /** Counts the cuts, so a piece half played when the captain talks over it stops there. */
    @Volatile private var cuts = 0
    private var record: AudioRecord? = null
    private var track: AudioTrack? = null
    private var echo: AcousticEchoCanceler? = null
    private var modeBefore: Int? = null
    private var workers = emptyList<Thread>()

    private val voice = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
    private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT).setAudioAttributes(voice)
        .setOnAudioFocusChangeListener({ change ->
            // A phone call or another app took the sound.
            if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) gone()
        }, main).build()
    private val devices = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = route()
        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = route()
    }

    // A call asks for the microphone (`PhoneCallAudio.allowed`) before it opens its sound.
    @SuppressLint("MissingPermission")
    fun open() {
        if (manager.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) throw PhoneError.Unavailable
        modeBefore = manager.mode
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        route()
        manager.registerAudioDeviceCallback(devices, main)

        val heard = AudioFormat.Builder().setSampleRate(PhoneContract.callAudioInRate).setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setChannelMask(AudioFormat.CHANNEL_IN_MONO).build()
        val room = AudioRecord.getMinBufferSize(heard.sampleRate, heard.channelMask, heard.encoding)
        if (room <= 0) throw PhoneError.Unavailable
        val record = AudioRecord.Builder().setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION).setAudioFormat(heard)
            .setBufferSizeInBytes(maxOf(room, PhoneContract.callAudioInRate / 2)).build()
        this.record = record
        // The source asks for the phone's canceller by itself; a phone that also offers it as an effect has it turned on.
        if (AcousticEchoCanceler.isAvailable()) echo = AcousticEchoCanceler.create(record.audioSessionId)?.apply { enabled = true }

        val said = AudioFormat.Builder().setSampleRate(PhoneContract.callAudioOutRate).setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build()
        // As small as the phone allows, so the drawn level and a cut are what is heard now.
        val track = AudioTrack.Builder().setAudioAttributes(voice).setAudioFormat(said).setTransferMode(AudioTrack.MODE_STREAM)
            .setBufferSizeInBytes(AudioTrack.getMinBufferSize(said.sampleRate, said.channelMask, said.encoding)).build()
        this.track = track

        record.startRecording()
        if (record.recordingState != AudioRecord.RECORDSTATE_RECORDING) throw PhoneError.Unavailable
        track.play()
        workers = listOf(thread(name = "call microphone") { listen(record) }, thread(name = "call voice") { speak(track) })
    }

    fun play(pcm: ByteArray) { queue.add(pcm) }

    fun cut() {
        cuts++
        queue.clear()
        runCatching { track?.run { pause(); flush(); play() } }
        level = 0.0
    }

    /** Nothing more is heard or played from here on; `close` gives the phone its sound back. */
    fun silence() {
        over = true
        queue.clear()
        runCatching { track?.run { pause(); flush() } }
        runCatching { record?.stop() }
    }

    fun close() {
        silence()
        manager.unregisterAudioDeviceCallback(devices)
        // A read or write still in the phone's audio service ends once both are stopped, and neither may outlive its track.
        workers.forEach { it.join() }
        echo?.release(); echo = null
        record?.release(); record = null
        track?.release(); track = null
        if (Build.VERSION.SDK_INT >= 31) manager.clearCommunicationDevice()
        else @Suppress("DEPRECATION") run { manager.isSpeakerphoneOn = false }
        modeBefore?.let { manager.mode = it }
        manager.abandonAudioFocusRequest(focus)
    }

    private fun gone() { if (!over) lost() }

    private fun listen(record: AudioRecord) {
        val samples = ShortArray(PhoneContract.callAudioInRate / 50)
        while (!over) {
            val count = runCatching { record.read(samples, 0, samples.size) }.getOrDefault(AudioRecord.ERROR)
            if (count < 0) { main.post(::gone); return }
            if (count == 0) continue
            val piece = FloatArray(count) { samples[it] / 32_768f }
            main.post { if (!over) hear(piece) }
        }
    }

    private fun speak(track: AudioTrack) {
        val step = PhoneContract.callAudioOutRate / 50 * 2
        while (!over) {
            val pcm = queue.poll(STEP_MS, TimeUnit.MILLISECONDS)
            if (pcm == null) { level = 0.0; continue }
            val cut = cuts
            for (from in pcm.indices step step) {
                if (over || cut != cuts) break
                val size = minOf(step, pcm.size - from)
                level = PhoneSpeechGate.loudness(FloatArray(size / 2) { at ->
                    ((pcm[from + at * 2 + 1].toInt() shl 8) or (pcm[from + at * 2].toInt() and 0xff)) / 32_768f
                })
                if (runCatching { track.write(pcm, from, size) }.getOrDefault(AudioTrack.ERROR) < 0) break
            }
        }
    }

    /** The captain's headset while one is connected, else the loudspeaker: a call with the first mate is held at arm's length. */
    private fun route() {
        if (over) return
        if (Build.VERSION.SDK_INT >= 31) {
            val found = manager.availableCommunicationDevices
            val device = HEADSETS.firstNotNullOfOrNull { type -> found.firstOrNull { it.type == type } }
                ?: found.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER } ?: return
            if (manager.communicationDevice?.id != device.id) manager.setCommunicationDevice(device)
        } else {
            val headset = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).any { it.type in HEADSETS }
            @Suppress("DEPRECATION") run { manager.isSpeakerphoneOn = !headset }
        }
    }

    private companion object {
        const val STEP_MS = 20L
        val HEADSETS = listOf(
            AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_HEARING_AID, AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
        )
    }
}
