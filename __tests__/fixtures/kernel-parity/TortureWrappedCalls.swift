// Calls under a prefix operator, `try` or `await`. tree-sitter-swift bound the
// operator to the leftmost operand until 0.7.6 (`!isReady()` parsed as
// `(!isReady)()`), and `try` and `await` to a chain's first call
// (`(try! Decoder()).decode(d)`); before a trailing closure (`t`) and after a
// subscript (`u`) they still do. None of them changes what is called. An
// operator before a parenthesized value, `!(x)` or `-(x)`, was a call of the
// operator, or a call with no callee; it is the operator and its operand.
import Foundation

let globalFlag = !Config.isEnabled()

final class Screen {
    static let ready = !Config.shared.isReady()
    let store = Store()
    var negated: Bool = !Store.isEmpty()

    func update(items: [Item], data: Data, id: Int) async throws -> Bool {
        let a = !isReady()
        let b = !store.contains(id)
        let c = !Config.check()
        let d = -abs(id)
        let e = !Settings.Defaults.isOn()
        let f = !Settings.Defaults.shared.isOn()
        let g = !self.isCancelled
        let h = !Config.shared.isEnabled
        let i = ~Mask.all.rawValue
        let j = try! Decoder().decode(Item.self, from: data)
        let k = try Parser.make().parse(data)
        let l = try! Parser.make().tokens().first()
        let m = try await Client.shared.fetch(id).items()
        let n = await loader.load().items()
        let o = try !isValid(data)
        let p: Result<Int, Error> = .success(id)
        let q = !(items.isEmpty)
        let r = -(id + 1)
        let s = -(id)
        let t = !items.contains { $0.id == id }
        let u = try stores[id].load(data)
        if !items.contains(where: { $0.id == id }) {
            return !store.remove(id)
        }
        guard !Task.isCancelled, !isReady() else { return false }
        let v = Box<Int>.make(3)
        let w = !Room.Box<Pair<Int, [String]>>.isFull()
        let x = id + Box< /* < */ Int>?.make(3)
        let y = Box<Int>.make(3).open()
        let z = Outer<Int>.Box.make(3)
        _ = (a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p, q, r, s, t, u, v, w, x, y, z)
        return !Config.check() && -Offset.zero() < 0
    }

    func isReady() -> Bool { true }
    func isValid(_ d: Data) throws -> Bool { true }
    var isCancelled: Bool { false }
}
