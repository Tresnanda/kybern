//! What Kybern asks of a sandbox's X server itself: its size, another size, and where the pointer is. Only a server on this
//! machine, over its own socket.

use anyhow::{Context, Result, ensure};
use x11rb::connection::Connection as _;
use x11rb::protocol::randr::{self, ConnectionExt as _};
use x11rb::protocol::xfixes::ConnectionExt as _;
use x11rb::protocol::xproto::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;

pub struct X {
    connection: RustConnection,
    screen: usize,
}

impl X {
    pub fn open(display: &str) -> Result<Self> {
        let (connection, screen) = x11rb::connect(Some(display)).context("the screen's X server doesn't answer")?;
        // The server answers nothing of this extension before.
        let _ = connection.xfixes_query_version(4, 0)?.reply();
        Ok(Self { connection, screen })
    }

    fn root(&self) -> u32 {
        self.connection.setup().roots[self.screen].root
    }

    pub fn size(&self) -> Result<(u16, u16)> {
        let root = self.connection.get_geometry(self.root())?.reply()?;
        Ok((root.width, root.height))
    }

    pub fn pointer(&self) -> Result<(i16, i16)> {
        let at = self.connection.query_pointer(self.root())?.reply()?;
        Ok((at.root_x, at.root_y))
    }

    /// What the program under the pointer calls its shape, such as `xterm` or `text`.
    pub fn cursor(&self) -> Result<String> {
        Ok(String::from_utf8(self.connection.xfixes_get_cursor_image_and_name()?.reply()?.name)?)
    }

    /// Give the screen another size, as `xrandr --newmode`, `--addmode` and `--mode` do. The windows on it stay open.
    pub fn resize(&self, width: u16, height: u16) -> Result<()> {
        let (x, root) = (&self.connection, self.root());
        let limits = x.randr_get_screen_size_range(root)?.reply()?;
        ensure!(width <= limits.max_width && height <= limits.max_height, "the X server can't be that large");
        let now = x.randr_get_screen_resources_current(root)?.reply()?;
        let mut output = None;
        for candidate in &now.outputs {
            let info = x.randr_get_output_info(*candidate, now.config_timestamp)?.reply()?;
            if info.connection == randr::Connection::CONNECTED && !info.crtcs.is_empty() {
                output = Some((*candidate, info));
                break;
            }
        }
        let (output, info) = output.context("the X server has no output")?;
        let crtc = if info.crtc == x11rb::NONE { info.crtcs[0] } else { info.crtc };
        let fits = |mode: &&randr::ModeInfo| (mode.width, mode.height) == (width, height) && info.modes.contains(&mode.id);
        let mode = match now.modes.iter().find(fits) {
            Some(mode) => mode.id,
            None => {
                // No monitor reads these timings; they only have to make sense together, at 60 pictures a second.
                let name = format!("kybern-{width}x{height}");
                let (htotal, vtotal) = (width.saturating_add(160), height.saturating_add(30));
                let mode = randr::ModeInfo {
                    width,
                    height,
                    dot_clock: u32::from(htotal) * u32::from(vtotal) * 60,
                    hsync_start: width.saturating_add(48),
                    hsync_end: width.saturating_add(80),
                    htotal,
                    vsync_start: height.saturating_add(3),
                    vsync_end: height.saturating_add(8),
                    vtotal,
                    name_len: name.len() as u16,
                    ..Default::default()
                };
                let made = match x.randr_create_mode(root, mode, name.as_bytes())?.reply() {
                    Ok(made) => made.mode,
                    // One of this name is there, and wasn't given to this output.
                    Err(_) => {
                        now.modes
                            .iter()
                            .find(|mode| (mode.width, mode.height) == (width, height))
                            .context("the X server refused the size")?
                            .id
                    }
                };
                x.randr_add_output_mode(output, made)?.check()?;
                made
            }
        };
        let old = self.size()?;
        let millimeters = |pixels: u16| u32::from(pixels) * 254 / 960;
        let set_screen = |width: u16, height: u16| -> Result<()> {
            Ok(x.randr_set_screen_size(root, width, height, millimeters(width), millimeters(height))?.check()?)
        };
        // The picture always lies inside the screen, so the screen grows first and shrinks last.
        let (wide, high) = (old.0.max(width), old.1.max(height));
        if (wide, high) != old {
            set_screen(wide, high)?;
        }
        let set =
            x.randr_set_crtc_config(crtc, x11rb::CURRENT_TIME, now.config_timestamp, 0, 0, mode, randr::Rotation::ROTATE0, &[output])?;
        ensure!(set.reply()?.status == randr::SetConfig::SUCCESS, "the X server refused the size");
        if (wide, high) != (width, height) {
            set_screen(width, height)?;
        }
        x.flush()?;
        Ok(())
    }
}
