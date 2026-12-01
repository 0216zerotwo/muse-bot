import AVFoundation
import Foundation

/// 朗读倍速: 1.0x / 1.25x / 1.5x. Server neural audio plays at `playerRate` (`AVAudioPlayer.rate`);
/// the on-device voice uses the matching `AVSpeechUtterance.rate`.
enum SpeechRate: Double, CaseIterable, Identifiable, Sendable {
    case normal = 1.0
    case fast = 1.25
    case faster = 1.5

    var id: Double { rawValue }

    var label: String {
        switch self {
        case .normal: return "1.0x"
        case .fast: return "1.25x"
        case .faster: return "1.5x"
        }
    }

    var playerRate: Float { Float(rawValue) }

    /// `AVSpeechUtterance.rate` runs 0…1 with 0.5 as the default speed; these steps sound like 1.25x / 1.5x.
    var utteranceRate: Float {
        switch self {
        case .normal: return 0.5
        case .fast: return 0.56
        case .faster: return 0.62
        }
    }

    var next: SpeechRate {
        let all = Self.allCases
        let index = all.firstIndex(of: self) ?? 0
        return all[(index + 1) % all.count]
    }

    /// The stored speed (UserDefaults gives 0 when unset) as the nearest supported step.
    nonisolated static func stored(_ value: Double) -> SpeechRate {
        guard value > 0 else { return .normal }
        return allCases.min { abs($0.rawValue - value) < abs($1.rawValue - value) } ?? .normal
    }
}

/// Removes its notification observers when released (so the observers need no isolated `deinit`).
final class NotificationTokens: @unchecked Sendable {
    private var tokens: [NSObjectProtocol] = []

    func add(_ token: NSObjectProtocol) { tokens.append(token) }

    deinit {
        for token in tokens { NotificationCenter.default.removeObserver(token) }
    }
}

/// 朗读: prefers server-side Neural TTS (`POST /api/webui/companion/tts`, cached MP3 played via
/// `AVAudioPlayer`) when `capabilities.tts == true`, seamlessly falling back to on-device
/// `AVSpeechSynthesizer` when offline or unavailable.
@MainActor
final class ReadAloud: NSObject, ObservableObject, AVSpeechSynthesizerDelegate, AVAudioPlayerDelegate {
    static let shared = ReadAloud()
    /// 设置 → 语音输入后朗读回复: a question asked by voice is answered aloud (as Pi does).
    nonisolated static let afterVoiceKey = "companion.read-after-voice"
    /// 朗读倍速 (`SpeechRate.rawValue`).
    nonisolated static let rateKey = "companion.read-rate"

    /// The message being read (either fetching neural audio or playing).
    @Published private(set) var speakingID: String?
    /// The message currently fetching/synthesizing neural TTS audio.
    @Published private(set) var loadingID: String?
    /// 朗读倍速, kept across launches.
    @Published private(set) var rate: SpeechRate = SpeechRate.stored(UserDefaults.standard.double(forKey: ReadAloud.rateKey))

    private let synthesizer = AVSpeechSynthesizer()
    private var audioPlayer: AVAudioPlayer?
    private var activePlayerID: ObjectIdentifier?
    private var neuralTask: Task<Void, Never>?
    private var playbackGeneration = UUID()
    /// What the on-device voice is saying, so a speed change can restart it at the new speed.
    private var systemSpeech: (id: String, words: String)?
    private let observers = NotificationTokens()

    override private init() {
        super.init()
        synthesizer.delegate = self
        observeAudioSession()
    }

    /// An incoming call, Siri or an alarm takes the audio (`interruptionNotification`), and unplugging
    /// headphones (`routeChangeNotification`) must end the reading: neither calls the finish delegates,
    /// which used to leave `speakingID` set (a stuck "停止朗读" button) for good.
    private func observeAudioSession() {
        let center = NotificationCenter.default
        let session = AVAudioSession.sharedInstance()
        observers.add(center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: .main) { [weak self] note in
            let typeRaw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            Task { @MainActor in self?.handleInterruption(typeRaw: typeRaw) }
        })
        observers.add(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: session, queue: .main) { [weak self] note in
            let reasonRaw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
            Task { @MainActor in self?.handleRouteChange(reasonRaw: reasonRaw) }
        })
    }

    func handleInterruption(typeRaw: UInt?) {
        guard let typeRaw, AVAudioSession.InterruptionType(rawValue: typeRaw) == .began else { return }
        endReadingAfterSystemEvent()
    }

    func handleRouteChange(reasonRaw: UInt?) {
        guard let reasonRaw, AVAudioSession.RouteChangeReason(rawValue: reasonRaw) == .oldDeviceUnavailable else { return }
        endReadingAfterSystemEvent()
    }

    private func endReadingAfterSystemEvent() {
        guard speakingID != nil || loadingID != nil else { return }
        playbackGeneration = UUID()
        cancelPlayback(deactivateAudioSession: false)
    }

    func toggle(_ id: String, text: String, store: CompanionStore? = nil) {
        if speakingID == id { stop() } else { speak(id, text: text, store: store) }
    }

    /// 1.0x → 1.25x → 1.5x → 1.0x.
    func cycleRate() { setRate(rate.next) }

    func setRate(_ next: SpeechRate) {
        guard next != rate else { return }
        rate = next
        UserDefaults.standard.set(next.rawValue, forKey: Self.rateKey)
        // Neural audio changes speed at once; the on-device voice restarts its sentence at the new speed.
        audioPlayer?.rate = next.playerRate
        if let speech = systemSpeech, speakingID == speech.id, synthesizer.isSpeaking {
            speakSystem(speech.id, words: speech.words)
        }
    }

    func speak(_ id: String, text: String, store: CompanionStore? = nil) {
        let words = SpokenText.of(text)
        guard !words.isEmpty else { return }
        cancelPlayback(deactivateAudioSession: false)
        let currentGen = UUID()
        playbackGeneration = currentGen

        if let store, store.ttsAvailable, store.connected, let api = store.api {
            speakingID = id
            loadingID = id
            neuralTask = Task { @MainActor [weak self] in
                guard let self else { return }
                await self.playNeuralOrFallback(id: id, words: words, api: api, generation: currentGen)
            }
            return
        }

        speakSystem(id, words: words)
    }

    func stop() {
        playbackGeneration = UUID()
        cancelPlayback(deactivateAudioSession: true)
    }

    private func cancelPlayback(deactivateAudioSession: Bool) {
        neuralTask?.cancel()
        neuralTask = nil
        if let player = audioPlayer {
            player.delegate = nil
            player.stop()
            audioPlayer = nil
            activePlayerID = nil
        }
        systemSpeech = nil
        if synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
        }
        loadingID = nil
        speakingID = nil
        if deactivateAudioSession {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    private func playNeuralOrFallback(id: String, words: String, api: APIClient, generation: UUID) async {
        let cacheURL = LocalStore.url("tts", server: api.baseURL.absoluteString, name: words)
        do {
            var audioData: Data? = await Task.detached(priority: .userInitiated) {
                LocalStore.read(cacheURL)
            }.value
            guard generation == playbackGeneration, !Task.isCancelled else { return }

            if audioData == nil || audioData?.isEmpty == true {
                let response = try await api.post("/api/webui/companion/tts", payload: ["text": .string(words)])
                guard generation == playbackGeneration, !Task.isCancelled else { return }
                guard response["ok"].boolValue, let mediaPath = response["url"].nonemptyString else {
                    throw ServiceError.message("语音生成失败")
                }
                let downloaded = try await api.getData(mediaPath, authenticated: false)
                guard generation == playbackGeneration, !Task.isCancelled else { return }
                guard !downloaded.isEmpty else { throw ServiceError.message("语音文件为空") }
                audioData = downloaded
                Task.detached(priority: .utility) { LocalStore.write(downloaded, to: cacheURL) }
            }

            guard let data = audioData, !data.isEmpty else { throw ServiceError.message("语音文件为空") }
            try activatePlaybackSession()
            let player = try AVAudioPlayer(data: data)
            player.delegate = self
            // `enableRate` has to be set before `prepareToPlay` for `rate` to take effect.
            player.enableRate = true
            player.rate = rate.playerRate
            guard player.prepareToPlay(), player.play() else {
                throw ServiceError.message("语音播放启动失败")
            }
            guard generation == playbackGeneration, !Task.isCancelled else {
                player.delegate = nil
                player.stop()
                return
            }
            audioPlayer = player
            activePlayerID = ObjectIdentifier(player)
            loadingID = nil
            speakingID = id
        } catch is CancellationError {
            return
        } catch {
            guard generation == playbackGeneration, !Task.isCancelled else { return }
            loadingID = nil
            speakSystem(id, words: words)
        }
    }

    private func activatePlaybackSession() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
        try session.setActive(true)
    }

    private func speakSystem(_ id: String, words: String) {
        if let player = audioPlayer {
            player.delegate = nil
            player.stop()
            audioPlayer = nil
            activePlayerID = nil
        }
        synthesizer.stopSpeaking(at: .immediate)
        try? activatePlaybackSession()
        let utterance = AVSpeechUtterance(string: words)
        utterance.voice = Self.voice(chinese: SpokenText.isChinese(words))
        utterance.rate = rate.utteranceRate
        systemSpeech = (id: id, words: words)
        loadingID = nil
        speakingID = id
        synthesizer.speak(utterance)
    }

    private func finished() {
        guard !synthesizer.isSpeaking, audioPlayer == nil, loadingID == nil else { return }
        speakingID = nil
        systemSpeech = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func audioFinished(_ playerID: ObjectIdentifier) {
        guard activePlayerID == playerID else { return }
        audioPlayer?.delegate = nil
        audioPlayer = nil
        activePlayerID = nil
        finished()
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in self.finished() }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor in self.finished() }
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        let playerID = ObjectIdentifier(player)
        Task { @MainActor in self.audioFinished(playerID) }
    }

    nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        let playerID = ObjectIdentifier(player)
        Task { @MainActor in self.audioFinished(playerID) }
    }

    /// The best installed voice for the language (premium, then enhanced, then the default one).
    private static func voice(chinese: Bool) -> AVSpeechSynthesisVoice? {
        let language = chinese ? "zh-CN" : "en-US"
        let installed = AVSpeechSynthesisVoice.speechVoices().filter { $0.language == language }
        return installed.max { $0.quality.rawValue < $1.quality.rawValue } ?? AVSpeechSynthesisVoice(language: language)
    }
}
