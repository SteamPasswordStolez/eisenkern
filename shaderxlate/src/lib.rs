//! GLSL -> WGSL with naga, for a WebGPU engine that gets its shaders from three.js.
//!
//! No bindings are generated: the page asks `reserve(n)` for room, writes the shader's UTF-8 bytes there, calls
//! `preprocess(n)` or `translate(n, stage)` (0 vertex, 1 fragment) and reads the answer at `result_ptr()`. The
//! number that comes back is the answer's length; a negative one means that an error message lies there instead.

use std::cell::RefCell;

thread_local! {
    static BUF: RefCell<Vec<u8>> = RefCell::new(Vec::new());
}

/// Makes room for `n` bytes of input and returns where to write them.
#[no_mangle]
pub extern "C" fn reserve(n: usize) -> *mut u8 {
    BUF.with(|b| {
        let mut b = b.borrow_mut();
        b.clear();
        b.resize(n, 0);
        b.as_mut_ptr()
    })
}

/// Where the last result is.
#[no_mangle]
pub extern "C" fn result_ptr() -> *const u8 {
    BUF.with(|b| b.borrow().as_ptr())
}

fn run(src: &str, stage: u32) -> Result<String, String> {
    let stage = if stage == 0 { naga::ShaderStage::Vertex } else { naga::ShaderStage::Fragment };
    let mut front = naga::front::glsl::Frontend::default();
    let module = front
        .parse(&naga::front::glsl::Options::from(stage), src)
        .map_err(|e| e.emit_to_string(src))?;
    let info = naga::valid::Validator::new(naga::valid::ValidationFlags::all(), naga::valid::Capabilities::all())
        .validate(&module)
        .map_err(|e| e.emit_to_string(src))?;
    naga::back::wgsl::write_string(&module, &info, naga::back::wgsl::WriterFlags::empty()).map_err(|e| e.to_string())
}

/// Translates the `len` bytes written at `reserve`; the WGSL (or the error) replaces them.
#[no_mangle]
pub extern "C" fn translate(len: usize, stage: u32) -> i32 {
    let input = BUF.with(|b| String::from_utf8_lossy(&b.borrow()[..len]).into_owned());
    let (ok, out) = match run(&input, stage) {
        Ok(s) => (true, s),
        Err(e) => (false, e),
    };
    BUF.with(|b| {
        let mut b = b.borrow_mut();
        b.clear();
        b.extend_from_slice(out.as_bytes());
        let n = b.len() as i32;
        if ok { n } else { -n }
    })
}

/// Runs the GLSL preprocessor (macros, #if) over the `len` bytes at `reserve`; the tokens, as text one
/// statement a line, replace them (negative length: an error message instead). `#version` and pragmas are
/// left out: the caller writes its own header.
#[no_mangle]
pub extern "C" fn preprocess(len: usize) -> i32 {
    use pp_rs::token::{Punct, TokenValue};
    let input = BUF.with(|b| String::from_utf8_lossy(&b.borrow()[..len]).into_owned());
    let mut out = String::with_capacity(input.len());
    let mut err: Option<String> = None;
    for item in pp_rs::pp::Preprocessor::new(&input) {
        match item {
            Err((e, loc)) => {
                err = Some(format!("{:?} at {}", e, loc.start));
                break;
            }
            Ok(tok) => {
                let piece: String = match tok.value {
                    TokenValue::Ident(s) => s,
                    TokenValue::Integer(i) => format!("{}{}", i.value, if i.signed { "" } else { "u" }),
                    TokenValue::Float(f) => {
                        let s = format!("{:?}", f.value);
                        if s.contains('.') || s.contains('e') || s.contains("inf") || s.contains("NaN") { s } else { format!("{}.0", s) }
                    }
                    TokenValue::Punct(p) => match p {
                        Punct::AddAssign => "+=", Punct::SubAssign => "-=", Punct::MulAssign => "*=", Punct::DivAssign => "/=",
                        Punct::ModAssign => "%=", Punct::LeftShiftAssign => "<<=", Punct::RightShiftAssign => ">>=",
                        Punct::AndAssign => "&=", Punct::XorAssign => "^=", Punct::OrAssign => "|=",
                        Punct::Increment => "++", Punct::Decrement => "--", Punct::LogicalAnd => "&&", Punct::LogicalOr => "||",
                        Punct::LogicalXor => "^^", Punct::LessEqual => "<=", Punct::GreaterEqual => ">=", Punct::EqualEqual => "==",
                        Punct::NotEqual => "!=", Punct::LeftShift => "<<", Punct::RightShift => ">>",
                        Punct::LeftBrace => "{", Punct::RightBrace => "}", Punct::LeftParen => "(", Punct::RightParen => ")",
                        Punct::LeftBracket => "[", Punct::RightBracket => "]", Punct::LeftAngle => "<", Punct::RightAngle => ">",
                        Punct::Semicolon => ";", Punct::Comma => ",", Punct::Colon => ":", Punct::Dot => ".", Punct::Equal => "=",
                        Punct::Bang => "!", Punct::Minus => "-", Punct::Tilde => "~", Punct::Plus => "+", Punct::Star => "*",
                        Punct::Slash => "/", Punct::Percent => "%", Punct::Pipe => "|", Punct::Caret => "^", Punct::Ampersand => "&",
                        Punct::Question => "?",
                    }
                    .to_string(),
                    TokenValue::Version(_) | TokenValue::Extension(_) | TokenValue::Pragma(_) => continue,
                };
                out.push_str(&piece);
                out.push(if piece == ";" || piece == "{" || piece == "}" { '\n' } else { ' ' });
            }
        }
    }
    let (ok, text) = match err {
        Some(e) => (false, e),
        None => (true, out),
    };
    BUF.with(|b| {
        let mut b = b.borrow_mut();
        b.clear();
        b.extend_from_slice(text.as_bytes());
        let n = b.len() as i32;
        if ok { n } else { -n }
    })
}
