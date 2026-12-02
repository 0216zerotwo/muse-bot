import XCTest
@testable import Companion

/// Wave 9 Liquid Glass 样式辅助函数：纯逻辑部分（哈希色相、域名首字母、字数、进度夹紧、减弱动态门控）。
final class Wave9GlassKitTests: XCTestCase {
    func testDomainHueIsStableAndCaseInsensitive() {
        let hue = GlassTokens.hue(for: "github.com")
        XCTAssertEqual(hue, GlassTokens.hue(for: "github.com"))
        XCTAssertEqual(hue, GlassTokens.hue(for: "GitHub.com"))
        XCTAssertGreaterThanOrEqual(hue, 0)
        XCTAssertLessThan(hue, 1)
        XCTAssertNotEqual(GlassTokens.hue(for: "github.com"), GlassTokens.hue(for: "wikipedia.org"))
    }

    func testDomainInitialSkipsSchemeAndWww() {
        XCTAssertEqual(GlassTokens.initial(of: "www.example.invalid"), "E")
        XCTAssertEqual(GlassTokens.initial(of: "https://news.example.invalid/a"), "N")
        XCTAssertEqual(GlassTokens.initial(of: "  知乎.example.invalid "), "知")
        XCTAssertEqual(GlassTokens.initial(of: ""), "·")
    }

    func testApproximateLengthIgnoresWhitespace() {
        XCTAssertEqual(GlassTokens.approximateLength("先 想一想\n再回答"), 7)
        XCTAssertEqual(GlassTokens.approximateLength("   "), 0)
    }

    func testProgressIsClamped() {
        XCTAssertEqual(GlassTokens.clampedProgress(-0.5), 0)
        XCTAssertEqual(GlassTokens.clampedProgress(0.4), 0.4)
        XCTAssertEqual(GlassTokens.clampedProgress(3), 1)
        XCTAssertEqual(GlassTokens.clampedProgress(.nan), 0)
    }

    func testSpringRespectsReduceMotion() {
        XCTAssertNil(GlassTokens.spring(reduceMotion: true))
        XCTAssertNotNil(GlassTokens.spring(reduceMotion: false))
    }
}
