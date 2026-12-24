import Foundation
import UIKit
import Libmpv

// warning: metal API validation has been disabled to ignore crash when playing HDR videos.
// Edit Scheme -> Run -> Diagnostics -> Metal API Validation -> Turn it off
// https://github.com/KhronosGroup/MoltenVK/issues/2226
final class MPVMetalViewController: UIViewController {
    var metalLayer = MetalLayer()
    var mpv: OpaquePointer!
    var playDelegate: MPVPlayerDelegate?
    lazy var queue = DispatchQueue(label: "mpv", qos: .userInitiated)
    
    var playUrl: URL?
    var hdrAvailable : Bool = false

    /// Stop the C mpv core when the player is dismissed (including swipe-down),
    /// otherwise its audio keeps playing in the background and replaying a movie
    /// produces two copies of the same sound.
    deinit {
        // The existing MPV_EVENT_SHUTDOWN handler destroys the mpv core; sending
        // quit stops playback/audio immediately without a double destroy.
        if let mpv = mpv {
            mpv_command_string(mpv, "quit")
            self.mpv = nil
        }
    }
    var hdrEnabled = false {
        didSet {
            // FIXME: target-colorspace-hint does not support being changed at runtime.
            // this option should be set as early as possible otherwise can cause issues
            // not recommended to use this way.
            if hdrEnabled {
                checkError(mpv_set_option_string(mpv, "target-colorspace-hint", "yes"))
            } else {
                checkError(mpv_set_option_string(mpv, "target-colorspace-hint", "no"))
            }
        }
    }
    
    override func viewDidLoad() {
        super.viewDidLoad()
        
        // Use BOUNDS (own coordinate space), not frame — view.frame is in the
        // parent's space and gave half a picture after rotation to landscape.
        metalLayer.frame = view.bounds
        metalLayer.contentsScale = UIScreen.main.nativeScale
        metalLayer.framebufferOnly = true
        metalLayer.backgroundColor = UIColor.black.cgColor
        
        view.layer.addSublayer(metalLayer)
        
        setupMpv()
        
        if let url = playUrl {
            loadFile(url)
        }
    }
    
    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        
        let b = view.bounds
        metalLayer.frame = b
        // The demo's MetalLayer override can swallow a transient (0,0)
        // drawableSize during rotation, leaving the old portrait render
        // target — half the movie after rotating. Set it explicitly.
        let scale = metalLayer.contentsScale
        let size = CGSize(width: b.width * scale, height: b.height * scale)
        if size.width > 1, size.height > 1 { metalLayer.drawableSize = size }
    }
    
    func setupMpv() {
        mpv = mpv_create()
        if mpv == nil {
            print("failed creating context\n")
            exit(1)
        }
        
        // https://mpv.io/manual/stable/#options
#if DEBUG
        checkError(mpv_request_log_messages(mpv, "debug"))
#else
        checkError(mpv_request_log_messages(mpv, "no"))
#endif
#if os(macOS)
        checkError(mpv_set_option_string(mpv, "input-media-keys", "yes"))
#endif
        checkError(mpv_set_option(mpv, "wid", MPV_FORMAT_INT64, &metalLayer))
        checkError(mpv_set_option_string(mpv, "subs-match-os-language", "yes"))
        checkError(mpv_set_option_string(mpv, "subs-fallback", "yes"))
        checkError(mpv_set_option_string(mpv, "vo", "gpu-next"))
        checkError(mpv_set_option_string(mpv, "gpu-api", "vulkan"))
        checkError(mpv_set_option_string(mpv, "gpu-context", "moltenvk"))
        checkError(mpv_set_option_string(mpv, "hwdec", "videotoolbox"))
        checkError(mpv_set_option_string(mpv, "video-rotate", "no"))

//        checkError(mpv_set_option_string(mpv, "target-colorspace-hint", "yes")) // HDR passthrough
//        checkError(mpv_set_option_string(mpv, "tone-mapping-visualize", "yes"))  // only for debugging purposes
//        checkError(mpv_set_option_string(mpv, "profile", "fast"))   // can fix frame drop in poor device when play 4k

        
        checkError(mpv_initialize(mpv))
        
        mpv_observe_property(mpv, 0, MPVProperty.videoParamsSigPeak, MPV_FORMAT_DOUBLE)
        mpv_observe_property(mpv, 0, MPVProperty.pausedForCache, MPV_FORMAT_FLAG)
        mpv_observe_property(mpv, 0, MPVProperty.voConfigured, MPV_FORMAT_FLAG)
        mpv_observe_property(mpv, 0, MPVProperty.playbackTime, MPV_FORMAT_DOUBLE)
        mpv_observe_property(mpv, 0, MPVProperty.pause, MPV_FORMAT_FLAG)
        mpv_set_wakeup_callback(self.mpv, { (ctx) in
            let client = unsafeBitCast(ctx, to: MPVMetalViewController.self)
            client.readEvents()
        }, UnsafeMutableRawPointer(Unmanaged.passUnretained(self).toOpaque()))

        setupNotification()
    }
    
    public func setupNotification() {
        NotificationCenter.default.addObserver(self, selector: #selector(enterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        // didBecomeActive (not willEnterForeground): during a phone call the
        // app can enter foreground while still inactive, so play() was ignored
        // and the movie stayed paused. Fire only when truly interactive.
        NotificationCenter.default.addObserver(self, selector: #selector(enterForeground), name: UIApplication.didBecomeActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(orientationChanged), name: UIDevice.orientationDidChangeNotification, object: nil)
    }
    
    @objc public func enterBackground() {
        // Pause only. Toggling vid=no here left a BLACK picture with audio
        // still advancing to 100% when the app returned (control center,
        // Tailscale/Siri interruption). Keep the video output alive.
        pause()
    }
    
    @objc public func enterForeground() {
        // Re-assert the Metal drawable after a background/resume, then play.
        // No vid toggle — that was the black-screen cause.
        let b = view.bounds
        let size = CGSize(width: b.width * metalLayer.contentsScale,
                          height: b.height * metalLayer.contentsScale)
        if size.width > 1, size.height > 1 { metalLayer.drawableSize = size }
        play()
        // mpv can ignore the first play() while its VO is still resuming —
        // retry once shortly after so a phone call never leaves it paused.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard let self = self, self.mpv != nil else { return }
            if self.getFlag(MPVProperty.pause) { self.play() }
        }
    }
    
    @objc private func orientationChanged() {
        // mpv's gpu-next VO caches the window size from when it was created.
        // Recreate the video output after rotation so it fills the new frame.
        guard mpv != nil else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
            guard let self = self, self.mpv != nil else { return }
            self.checkError(mpv_set_option_string(self.mpv, "vid", "no"))
            self.checkError(mpv_set_option_string(self.mpv, "vid", "auto"))
            self.metalLayer.frame = self.view.bounds
        }
    }
    
    
    func loadFile(
        _ url: URL
    ) {
        var args = [url.absoluteString]
        var options = [String]()
        
        args.append("replace")
        
        if !options.isEmpty {
            args.append(options.joined(separator: ","))
        }
        
        command("loadfile", args: args)
        // Auto-select an English audio track once the file's track list is
        // known — mpv defaults to the file's first track, often a foreign dub.
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
            self?.selectEnglishAudio()
        }
    }
    
    /// Pick the first audio track whose language is English from mpv's
    /// track-list (lang / title), if there is one.
    func selectEnglishAudio() {
        guard mpv != nil else { return }
        guard let json = getString("track-list"),
              let data = json.data(using: .utf8),
              let tracks = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return }
        for t in tracks {
            guard let type = t["type"] as? String, type == "audio",
                  let aid = t["id"] as? Int else { continue }
            let lang = String(t["lang"] as? String ?? "").lowercased()
            let title = String(t["title"] as? String ?? "").lowercased()
            if lang.hasPrefix("en") || title.contains("english") || title.contains("eng") {
                var a = Int32(aid)
                mpv_set_property(mpv, "aid", MPV_FORMAT_INT64, &a)
                print("[mpv] selected English audio track \(aid)")
                return
            }
        }
    }
    
    /// Current playback position as a fraction (0...1).
    func currentFraction() -> Float {
        guard mpv != nil else { return 0 }
        let len = getDouble("duration")
        guard len > 0 else { return 0 }
        return Float(max(0, min(1, getDouble(MPVProperty.playbackTime) / len)))
    }
    
    /// Seek to a fraction (0...1) of the movie — used to resume where you left off.
    func seek(fraction: Float) {
        guard mpv != nil else { return }
        var pct = Double(fraction)
        pct = max(0, min(1, pct)) * 100
        command("seek", args: [String(format: "%.3f", pct), "absolute-percent"])
    }
    
    func togglePause() {
        getFlag(MPVProperty.pause) ? play() : pause()
    }
    
    func play() {
        setFlag(MPVProperty.pause, false)
    }
    
    func pause() {
        setFlag(MPVProperty.pause, true)
    }
    
    private func getDouble(_ name: String) -> Double {
        guard mpv != nil else { return 0.0 }
        var data = Double()
        mpv_get_property(mpv, name, MPV_FORMAT_DOUBLE, &data)
        return data
    }
    
    private func getString(_ name: String) -> String? {
        guard mpv != nil else { return nil }
        let cstr = mpv_get_property_string(mpv, name)
        let str: String? = cstr == nil ? nil : String(cString: cstr!)
        mpv_free(cstr)
        return str
    }
    
    private func getFlag(_ name: String) -> Bool {
        var data = Int64()
        mpv_get_property(mpv, name, MPV_FORMAT_FLAG, &data)
        return data > 0
    }
    
    private func setFlag(_ name: String, _ flag: Bool) {
        guard mpv != nil else { return }
        var data: Int = flag ? 1 : 0
        mpv_set_property(mpv, name, MPV_FORMAT_FLAG, &data)
    }
    
    
    func command(
        _ command: String,
        args: [String?] = [],
        checkForErrors: Bool = true,
        returnValueCallback: ((Int32) -> Void)? = nil
    ) {
        guard mpv != nil else {
            return
        }
        var cargs = makeCArgs(command, args).map { $0.flatMap { UnsafePointer<CChar>(strdup($0)) } }
        defer {
            for ptr in cargs where ptr != nil {
                free(UnsafeMutablePointer(mutating: ptr!))
            }
        }
        //print("\(command) -- \(args)")
        let returnValue = mpv_command(mpv, &cargs)
        if checkForErrors {
            checkError(returnValue)
        }
        if let cb = returnValueCallback {
            cb(returnValue)
        }
    }

    private func makeCArgs(_ command: String, _ args: [String?]) -> [String?] {
        if !args.isEmpty, args.last == nil {
            fatalError("Command do not need a nil suffix")
        }
        
        var strArgs = args
        strArgs.insert(command, at: 0)
        strArgs.append(nil)
        
        return strArgs
    }
    
    func readEvents() {
        queue.async { [weak self] in
            guard let self else { return }
            
            while self.mpv != nil {
                let event = mpv_wait_event(self.mpv, 0)
                if event?.pointee.event_id == MPV_EVENT_NONE {
                    break
                }
                
                switch event!.pointee.event_id {
                case MPV_EVENT_PROPERTY_CHANGE:
                    let dataOpaquePtr = OpaquePointer(event!.pointee.data)
                    if let property = UnsafePointer<mpv_event_property>(dataOpaquePtr)?.pointee {
                        let propertyName = String(cString: property.name)
                        switch propertyName {
                        case MPVProperty.videoParamsSigPeak:
                            if let sigPeak = UnsafePointer<Double>(OpaquePointer(property.data))?.pointee {
                                DispatchQueue.main.async {
                                    let maxEDRRange = self.view.window?.screen.potentialEDRHeadroom ?? 1.0
                                    // display screen support HDR and current playing HDR video
                                    self.hdrAvailable = maxEDRRange > 1.0 && sigPeak > 1.0
                                    self.playDelegate?.propertyChange(mpv: self.mpv, propertyName: propertyName, data: sigPeak)
                                }
                            }
                        case MPVProperty.pausedForCache:
                            let buffering = UnsafePointer<Bool>(OpaquePointer(property.data))?.pointee ?? true
                            DispatchQueue.main.async {
                                self.playDelegate?.propertyChange(mpv: self.mpv, propertyName: propertyName, data: buffering)
                            }
                        case MPVProperty.pause:
                            let paused = UnsafePointer<Bool>(OpaquePointer(property.data))?.pointee ?? false
                            DispatchQueue.main.async {
                                self.playDelegate?.propertyChange(mpv: self.mpv, propertyName: propertyName, data: paused)
                            }
                        case MPVProperty.voConfigured:
                            let ready = UnsafePointer<Bool>(OpaquePointer(property.data))?.pointee ?? false
                            DispatchQueue.main.async {
                                self.playDelegate?.propertyChange(mpv: self.mpv, propertyName: propertyName, data: ready)
                            }
                        case MPVProperty.playbackTime:
                            // time-pos only advances once real frames render —
                            // unlike vo-configured, which fires while the
                            // picture is still black on a cold torrent.
                            if let t = UnsafePointer<Double>(OpaquePointer(property.data))?.pointee {
                                DispatchQueue.main.async {
                                    self.playDelegate?.propertyChange(mpv: self.mpv, propertyName: propertyName, data: t)
                                }
                            }
                        default: break
                        }
                    }
                case MPV_EVENT_SHUTDOWN:
                    print("event: shutdown\n");
                    mpv_terminate_destroy(mpv);
                    mpv = nil;
                    break;
                case MPV_EVENT_LOG_MESSAGE:
                    let msg = UnsafeMutablePointer<mpv_event_log_message>(OpaquePointer(event!.pointee.data))
                    print("[\(String(cString: (msg!.pointee.prefix)!))] \(String(cString: (msg!.pointee.level)!)): \(String(cString: (msg!.pointee.text)!))", terminator: "")
                default:
                    let eventName = mpv_event_name(event!.pointee.event_id )
                    print("event: \(String(cString: (eventName)!))");
                }
                
            }
        }
    }
    
    
    private func checkError(_ status: CInt) {
        if status < 0 {
            print("MPV API error: \(String(cString: mpv_error_string(status)))\n")
        }
    }
    
}
