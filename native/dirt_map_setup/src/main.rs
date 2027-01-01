#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{self, File};
use std::io::{Cursor, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::windows::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use eframe::egui::{
    self, Align, Align2, Color32, FontData, FontDefinitions, FontFamily, FontId, Frame, Layout,
    Margin, RichText, CornerRadius, Stroke, Vec2,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use winreg::enums::HKEY_CURRENT_USER;
use winreg::RegKey;
use zip::ZipArchive;

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
#[cfg(any(debug_assertions, test))]
const EMBEDDED_PAYLOAD: &[u8] = include_bytes!("../payload.zip");
const FONT_DISPLAY: &[u8] = include_bytes!("../assets/BarlowCondensed-SemiBold.ttf");
const FONT_BODY: &[u8] = include_bytes!("../assets/IBMPlexSans.ttf");
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const SERVER_URL: &str = "http://127.0.0.1:8787/";
const INK: Color32 = Color32::from_rgb(16, 23, 25);
const INK_DEEP: Color32 = Color32::from_rgb(11, 16, 18);
const PANEL: Color32 = Color32::from_rgb(21, 30, 32);
const PANEL_RAISED: Color32 = Color32::from_rgb(28, 40, 42);
const LINE: Color32 = Color32::from_rgb(44, 59, 61);
const TEXT: Color32 = Color32::from_rgb(217, 216, 208);
const MUTED: Color32 = Color32::from_rgb(143, 155, 153);
const FAINT: Color32 = Color32::from_rgb(101, 115, 113);
const AMBER: Color32 = Color32::from_rgb(183, 123, 90);
const AMBER_HOT: Color32 = Color32::from_rgb(207, 154, 119);
const SAGE: Color32 = Color32::from_rgb(127, 156, 144);
const DANGER: Color32 = Color32::from_rgb(200, 121, 112);

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallRecord {
    product: String,
    version: String,
    game_directory: String,
    mod_directory: String,
    loader_path: String,
    loader_backup: Option<String>,
    #[serde(default)]
    installed_loader_sha256: String,
    installed_at: String,
}

enum WorkerMessage {
    Progress(f32, String),
    Installed(InstallRecord),
    Removed,
    Error(String),
}

enum Screen {
    Ready,
    About,
    Settings,
    Working { progress: f32, message: String },
    Complete,
    Removing,
    Removed,
    Error(String),
}

struct SetupApp {
    game_dir: String,
    running: bool,
    server_online: bool,
    installed: Option<InstallRecord>,
    screen: Screen,
    confirm_remove: bool,
    sender: Sender<WorkerMessage>,
    receiver: Receiver<WorkerMessage>,
    last_process_check: Instant,
    screen_key: u8,
}

impl SetupApp {
    fn new(cc: &eframe::CreationContext<'_>) -> Self {
        configure_style(&cc.egui_ctx);
        let game_dir = discover_dirt_town().unwrap_or_default();
        let installed = install_record(Path::new(&game_dir)).ok();
        let (sender, receiver) = mpsc::channel();
        Self {
            game_dir,
            running: dirt_town_running(),
            server_online: local_server_online(),
            installed,
            screen: if std::env::args().any(|argument| argument == "--settings") {
                Screen::Settings
            } else if std::env::args().any(|argument| argument == "--about") {
                Screen::About
            } else {
                Screen::Ready
            },
            confirm_remove: false,
            sender,
            receiver,
            last_process_check: Instant::now(),
            screen_key: 0,
        }
    }

    fn game_path(&self) -> Option<PathBuf> {
        let path = PathBuf::from(self.game_dir.trim());
        valid_game_dir(&path).then_some(path)
    }

    fn poll_worker(&mut self) {
        while let Ok(message) = self.receiver.try_recv() {
            match message {
                WorkerMessage::Progress(progress, message) => {
                    self.screen = Screen::Working { progress, message };
                }
                WorkerMessage::Installed(record) => {
                    self.installed = Some(record);
                    self.screen = Screen::Complete;
                    self.confirm_remove = false;
                }
                WorkerMessage::Removed => {
                    self.installed = None;
                    self.screen = Screen::Removed;
                }
                WorkerMessage::Error(message) => self.screen = Screen::Error(message),
            }
        }
    }

    fn begin_install(&mut self, context: egui::Context) {
        let Some(game) = self.game_path() else {
            self.screen = Screen::Error(
                "That folder does not contain dirttown.exe. Choose the Dirt Town game folder."
                    .to_string(),
            );
            return;
        };
        if dirt_town_running() {
            self.running = true;
            return;
        }
        self.screen = Screen::Working {
            progress: 0.03,
            message: "Preparing the install folder".to_string(),
        };
        let sender = self.sender.clone();
        thread::spawn(move || {
            let result = install_payload(&game, &sender, &context);
            match result {
                Ok(record) => {
                    let _ = sender.send(WorkerMessage::Installed(record));
                }
                Err(error) => {
                    let _ = sender.send(WorkerMessage::Error(error));
                }
            }
            context.request_repaint();
        });
    }

    fn begin_remove(&mut self, context: egui::Context) {
        let Some(game) = self.game_path() else {
            return;
        };
        if dirt_town_running() {
            self.running = true;
            self.confirm_remove = false;
            return;
        }
        self.screen = Screen::Removing;
        self.confirm_remove = false;
        let sender = self.sender.clone();
        thread::spawn(move || {
            match remove_install(&game) {
                Ok(()) => {
                    let _ = sender.send(WorkerMessage::Removed);
                }
                Err(error) => {
                    let _ = sender.send(WorkerMessage::Error(error));
                }
            }
            context.request_repaint();
        });
    }

    fn draw_header(&mut self, context: &egui::Context) {
        let mut target: Option<Screen> = None;
        let working = matches!(self.screen, Screen::Working { .. } | Screen::Removing);
        egui::TopBottomPanel::top("header")
            .exact_height(78.0)
            .frame(
                Frame::NONE
                    .fill(INK_DEEP)
                    .inner_margin(Margin::symmetric(26, 15))
                    .stroke(Stroke::new(1.0_f32, Color32::from_rgb(52, 55, 53))),
            )
            .show(context, |ui| {
                ui.horizontal_centered(|ui| {
                    let (mark_rect, _) = ui.allocate_exact_size(Vec2::splat(42.0), egui::Sense::hover());
                    ui.painter().rect_filled(mark_rect, 10.0, PANEL_RAISED);
                    ui.painter().rect_stroke(
                        mark_rect,
                        10.0,
                        Stroke::new(1.0_f32, Color32::from_rgb(78, 82, 79)),
                        egui::StrokeKind::Inside,
                    );
                    ui.painter().circle_stroke(
                        mark_rect.center() + Vec2::new(10.0, 8.0),
                        14.0,
                        Stroke::new(1.0_f32, Color32::from_rgba_unmultiplied(211, 116, 66, 90)),
                    );
                    ui.painter().text(
                        mark_rect.center(),
                        Align2::CENTER_CENTER,
                        "D",
                        FontId::new(28.0, display_family()),
                        AMBER_HOT,
                    );
                    ui.add_space(11.0);
                    ui.vertical(|ui| {
                        ui.add_space(1.0);
                        ui.label(display("DirtMap", 25.0, TEXT));
                        ui.label(body("Launcher for Dirt Town", 10.0, FAINT));
                    });
                    ui.add_space(42.0);
                    let home_active = matches!(
                        self.screen,
                        Screen::Ready | Screen::Complete | Screen::Working { .. }
                    );
                    if nav_button(ui, "Home", home_active).clicked() && !working {
                        target = Some(Screen::Ready);
                    }
                    if nav_button(ui, "About", matches!(self.screen, Screen::About)).clicked()
                        && !working
                    {
                        target = Some(Screen::About);
                    }
                    if nav_button(ui, "Settings", matches!(self.screen, Screen::Settings)).clicked()
                        && !working
                    {
                        target = Some(Screen::Settings);
                    }
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        ui.label(body(format!("Windows  ·  v{APP_VERSION}"), 11.0, MUTED));
                        ui.add_space(13.0);
                        server_pill(ui, self.server_online);
                    });
                });
            });
        if let Some(target) = target {
            self.screen = target;
        }
    }

    fn draw_main(&mut self, context: &egui::Context) {
        let enter = context.animate_value_with_time(
            egui::Id::new("launcher-screen-enter"),
            1.0,
            0.26,
        );
        egui::CentralPanel::default()
            .frame(Frame::NONE.fill(INK).inner_margin(Margin::symmetric(38, 34)))
            .show(context, |ui| {
                ui.add_space((1.0 - enter) * 10.0);
                ui.multiply_opacity(enter);
                match &self.screen {
                    Screen::Ready => self.draw_ready(ui, context),
                    Screen::About => {
                        egui::ScrollArea::vertical()
                            .auto_shrink([false, false])
                            .show(ui, |ui| self.draw_about(ui));
                    }
                    Screen::Settings => self.draw_settings(ui),
                    Screen::Working { progress, message } => {
                        self.draw_working(ui, *progress, message)
                    }
                    Screen::Complete => self.draw_complete(ui),
                    Screen::Removing => self.draw_removing(ui),
                    Screen::Removed => self.draw_removed(ui, context),
                    Screen::Error(error) => self.draw_error(ui, error.clone()),
                }
            });
    }

    fn draw_ready(&mut self, ui: &mut egui::Ui, context: &egui::Context) {
        let found = self.game_path().is_some();
        ui.label(display(
            if found {
                "DirtMap Launcher"
            } else {
                "Choose your Dirt Town folder."
            },
            37.0,
            TEXT,
        ));
        ui.add_space(6.0);
        ui.label(body(
            "Launch the local site map, update the installed bridge, or check the server address from Settings.",
            12.5,
            MUTED,
        ));
        ui.add_space(25.0);

        Frame::NONE
            .fill(PANEL)
            .corner_radius(CornerRadius::same(4))
            .stroke(Stroke::new(1.0_f32, LINE))
            .inner_margin(Margin::same(15))
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.vertical(|ui| {
                        ui.label(body("DIRT TOWN GAME FOLDER", 9.5, FAINT));
                        ui.add_space(5.0);
                        let response = ui.add(
                            egui::TextEdit::singleline(&mut self.game_dir)
                                .desired_width(445.0)
                                .font(FontId::new(12.5, FontFamily::Proportional))
                                .text_color(TEXT),
                        );
                        if response.changed() {
                            self.installed = install_record(Path::new(&self.game_dir)).ok();
                        }
                    });
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if ui
                            .add(secondary_button("Browse…", [92.0, 36.0]))
                            .clicked()
                        {
                            if let Some(path) = rfd::FileDialog::new()
                                .set_title("Choose the folder containing dirttown.exe")
                                .pick_folder()
                            {
                                self.game_dir = path.to_string_lossy().to_string();
                                self.installed =
                                    install_record(Path::new(&self.game_dir)).ok();
                            }
                        }
                    });
                });
            });

        if self.running {
            ui.add_space(13.0);
            warning_box(
                ui,
                "Dirt Town is running. The local map can be opened now. Close and save the game before updating installed files.",
            );
        }

        if let Some(record) = &self.installed {
            ui.add_space(13.0);
            Frame::NONE
                .fill(Color32::from_rgb(34, 43, 31))
                .corner_radius(CornerRadius::same(3))
                .stroke(Stroke::new(1.0_f32, Color32::from_rgb(76, 99, 64)))
                .inner_margin(Margin::same(13))
                .show(ui, |ui| {
                    ui.horizontal(|ui| {
                        ui.label(display("INSTALLED", 12.0, SAGE));
                        ui.label(body(format!("v{}", record.version), 11.0, MUTED));
                    });
                    ui.add_space(3.0);
                    ui.label(body(
                        "Starting Dirt Town opens the local map automatically. Use Update installed files after a launcher release.",
                        11.0,
                        MUTED,
                    ));
                });
        }

        ui.add_space(21.0);
        let enabled = found && !self.running;
        if self.installed.is_some() {
            ui.horizontal(|ui| {
                if ui
                    .add(
                        egui::Button::new(display("Open local map", 17.0, INK))
                            .fill(AMBER)
                            .stroke(Stroke::new(1.0_f32, AMBER_HOT))
                            .corner_radius(CornerRadius::same(4))
                            .min_size(Vec2::new(176.0, 46.0)),
                    )
                    .clicked()
                {
                    if webbrowser::open(SERVER_URL).is_err() {
                        self.screen = Screen::Error(
                            "Windows could not open the default browser.".to_string(),
                        );
                    }
                }
                if ui
                    .add_enabled(
                        enabled,
                        secondary_button("Update installed files", [178.0, 46.0]),
                    )
                    .clicked()
                {
                    self.begin_install(context.clone());
                }
            });
        } else {
            let install = ui.add_enabled(
                enabled,
                egui::Button::new(display("Install DirtMap", 17.0, INK))
                    .fill(AMBER)
                    .stroke(Stroke::new(1.0_f32, AMBER_HOT))
                    .corner_radius(CornerRadius::same(4))
                    .min_size(Vec2::new(210.0, 46.0)),
            );
            if install.clicked() {
                self.begin_install(context.clone());
            }
        }

        if self.installed.is_some() {
            ui.add_space(16.0);
            if self.confirm_remove {
                ui.label(body(
                    "Remove Dirt Map and restore the previous version.dll?",
                    11.0,
                    Color32::from_rgb(239, 172, 151),
                ));
                ui.horizontal(|ui| {
                    if ui
                        .add(secondary_button("Cancel", [88.0, 34.0]))
                        .clicked()
                    {
                        self.confirm_remove = false;
                    }
                    if ui
                        .add(egui::Button::new(body("Confirm removal", 11.5, TEXT))
                            .fill(Color32::from_rgb(92, 43, 35))
                            .stroke(Stroke::new(1.0_f32, DANGER))
                            .corner_radius(CornerRadius::same(3))
                            .min_size(Vec2::new(132.0, 34.0)))
                        .clicked()
                    {
                        self.begin_remove(context.clone());
                    }
                });
            } else if ui
                .add(
                    egui::Button::new(body("Remove Dirt Map", 11.0, Color32::from_rgb(194, 161, 150)))
                        .fill(Color32::TRANSPARENT)
                        .stroke(Stroke::new(1.0_f32, Color32::from_rgb(76, 65, 58)))
                        .corner_radius(CornerRadius::same(3))
                        .min_size(Vec2::new(132.0, 34.0)),
                )
                .clicked()
            {
                self.confirm_remove = true;
            }
        }

    }

    fn draw_about(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            ui.vertical(|ui| {
                ui.label(display("Built to make site planning less blind.", 35.0, TEXT));
                ui.add_space(4.0);
                ui.label(body(
                    "The map, installer, updater, and release pipeline are maintained as one project.",
                    12.0,
                    MUTED,
                ));
            });
            ui.with_layout(Layout::right_to_left(Align::TOP), |ui| {
                if ui
                    .add(secondary_button("Back to launcher", [142.0, 34.0]))
                    .clicked()
                {
                    self.screen = Screen::Ready;
                }
            });
        });
        ui.add_space(18.0);

        Frame::NONE
            .fill(Color32::from_rgb(57, 45, 24))
            .corner_radius(CornerRadius::same(4))
            .stroke(Stroke::new(1.0_f32, Color32::from_rgb(119, 88, 36)))
            .inner_margin(Margin::same(16))
            .show(ui, |ui| {
                ui.label(display("WHY I MADE DIRT MAP", 11.0, AMBER_HOT));
                ui.add_space(5.0);
                ui.label(body(
                    "I wanted a better map for Dirt Town: something I could zoom, pan, and actually read while planning a site. The in-game map is useful, but placing grading sticks, finding mission corners, and keeping track of crew and moving ground is easier when the site has room to breathe. Dirt Map turns that idea into a launcher that stays out of the way: install once, start Dirt Town, and get a clearer live map.",
                    12.0,
                    Color32::from_rgb(232, 218, 190),
                ));
            });
        ui.add_space(18.0);

        ui.columns(2, |columns| {
            columns[0].label(display("BEHIND THE MOD", 12.0, AMBER));
            columns[0].add_space(7.0);
            Frame::NONE
                .fill(PANEL)
                .corner_radius(CornerRadius::same(4))
                .stroke(Stroke::new(1.0_f32, LINE))
                .inner_margin(Margin::same(15))
                .show(&mut columns[0], |ui| {
                    ui.label(display("Vvoidddd", 27.0, TEXT));
                    ui.label(body("Creator, developer, interface designer, and release maintainer.", 11.5, MUTED));
                    ui.add_space(12.0);
                    ui.label(body(
                        "Built the native bridge, live layout views, mission controls, automatic updater, installer, release workflow, and documentation. Dirt Map is an independent community project and is not affiliated with Skyturns.",
                        11.0,
                        Color32::from_rgb(190, 196, 184),
                    ));
                    ui.add_space(12.0);
                    ui.label(body("github.com/Vvoidddd/DirtMap", 11.0, Color32::from_rgb(238, 184, 94)));
                });

            columns[1].label(display("FOUNDATIONS & CREDITS", 12.0, AMBER));
            columns[1].add_space(7.0);
            Frame::NONE
                .fill(PANEL)
                .corner_radius(CornerRadius::same(4))
                .stroke(Stroke::new(1.0_f32, LINE))
                .inner_margin(Margin::same(15))
                .show(&mut columns[1], |ui| {
                    credit_line(ui, "Dirt Town Mod Loader", "veilednet · Plugin SDK and runtime foundation");
                    credit_line(ui, "Dirt Town", "Skyturns · the game and in-world map subject");
                    credit_line(ui, "Typefaces", "Barlow Condensed and IBM Plex Sans · SIL Open Font License");
                    credit_line(ui, "Native & web tools", "Rust, egui, Node.js, Vite, React, zip, ureq");
                    credit_line(ui, "Development assistance", "OpenAI Codex · implementation and verification");
                });
        });
    }

    fn draw_settings(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            ui.vertical(|ui| {
                ui.label(display("Settings & local server", 35.0, TEXT));
                ui.add_space(4.0);
                ui.label(body(
                    "The map is served only on this PC while Dirt Town is running.",
                    12.0,
                    MUTED,
                ));
            });
            ui.with_layout(Layout::right_to_left(Align::TOP), |ui| {
                if ui
                    .add(secondary_button("Back to home", [124.0, 34.0]))
                    .clicked()
                {
                    self.screen = Screen::Ready;
                }
            });
        });
        ui.add_space(22.0);

        Frame::NONE
            .fill(PANEL)
            .corner_radius(CornerRadius::same(5))
            .stroke(Stroke::new(1.0_f32, LINE))
            .inner_margin(Margin::same(18))
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.vertical(|ui| {
                        ui.label(display("LOCAL MAP ADDRESS", 11.0, AMBER_HOT));
                        ui.add_space(5.0);
                        ui.add(
                            egui::Label::new(
                                display(SERVER_URL, 25.0, TEXT)
                                    .family(FontFamily::Proportional),
                            )
                            .selectable(true),
                        );
                    });
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if ui
                            .add(
                                egui::Button::new(display("Open local map", 15.0, INK))
                                    .fill(AMBER)
                                    .stroke(Stroke::new(1.0_f32, AMBER_HOT))
                                    .corner_radius(CornerRadius::same(4))
                                    .min_size(Vec2::new(148.0, 42.0)),
                            )
                            .clicked()
                        {
                            if webbrowser::open(SERVER_URL).is_err() {
                                self.screen = Screen::Error(
                                    "Windows could not open the default browser.".to_string(),
                                );
                            }
                        }
                    });
                });
                ui.add_space(12.0);
                server_pill(ui, self.server_online);
                ui.add_space(8.0);
                ui.label(body(
                    if self.server_online {
                        "The local server is responding now. Open the link here if Dirt Town did not bring the browser forward."
                    } else {
                        "The local server is offline. Start Dirt Town normally, wait a moment, then open this address."
                    },
                    11.0,
                    MUTED,
                ));
            });

        ui.add_space(17.0);
        ui.columns(2, |columns| {
            Frame::NONE
                .fill(PANEL)
                .corner_radius(CornerRadius::same(4))
                .stroke(Stroke::new(1.0_f32, LINE))
                .inner_margin(Margin::same(16))
                .show(&mut columns[0], |ui| {
                    ui.label(display("INSTALLATION", 12.0, AMBER_HOT));
                    ui.add_space(9.0);
                    settings_line(
                        ui,
                        "Dirt Town",
                        self.game_path()
                            .map(|path| path.to_string_lossy().to_string())
                            .unwrap_or_else(|| "Not found".to_string()),
                    );
                    settings_line(
                        ui,
                        "Installed launcher record",
                        self.installed
                            .as_ref()
                            .map(|record| format!("v{}", record.version))
                            .unwrap_or_else(|| "Not installed".to_string()),
                    );
                    settings_line(
                        ui,
                        "Safety",
                        "Never edits dirttown.exe or data.pack".to_string(),
                    );
                });
            Frame::NONE
                .fill(PANEL)
                .corner_radius(CornerRadius::same(4))
                .stroke(Stroke::new(1.0_f32, LINE))
                .inner_margin(Margin::same(16))
                .show(&mut columns[1], |ui| {
                    ui.label(display("UPDATES & PRIVACY", 12.0, AMBER_HOT));
                    ui.add_space(9.0);
                    settings_line(
                        ui,
                        "Automatic updates",
                        "Checked at game start; new bridge loads next launch".to_string(),
                    );
                    settings_line(
                        ui,
                        "Local data",
                        "%LOCALAPPDATA%\\DirtMap".to_string(),
                    );
                    settings_line(
                        ui,
                        "Network",
                        "No account and no cloud telemetry".to_string(),
                    );
                });
        });
    }

    fn draw_working(&self, ui: &mut egui::Ui, progress: f32, message: &str) {
        ui.label(display("Installing Dirt Map", 37.0, TEXT));
        ui.add_space(8.0);
        ui.label(body(
            "Keep this window open. The launcher is installing the loader, bridge, browser application, and portable host.",
            12.5,
            MUTED,
        ));
        ui.add_space(34.0);
        Frame::NONE
            .fill(PANEL)
            .corner_radius(CornerRadius::same(4))
            .stroke(Stroke::new(1.0_f32, LINE))
            .inner_margin(Margin::same(18))
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.label(body("INSTALL PROGRESS", 9.5, FAINT));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        ui.label(body(format!("{}%", (progress * 100.0).round()), 11.0, AMBER));
                    });
                });
                ui.add_space(10.0);
                ui.add(
                    egui::ProgressBar::new(progress.clamp(0.0, 1.0))
                        .desired_width(470.0)
                        .desired_height(9.0)
                        .fill(AMBER)
                        .animate(true),
                );
                ui.add_space(13.0);
                ui.label(body(message, 12.0, TEXT));
            });
    }

    fn draw_complete(&self, ui: &mut egui::Ui) {
        ui.label(display("You're ready to map the site.", 37.0, TEXT));
        ui.add_space(6.0);
        ui.label(body(
            "Dirt Map is installed. Start Dirt Town normally; the map page opens by itself.",
            12.5,
            MUTED,
        ));
        ui.add_space(28.0);
        Frame::NONE
            .fill(Color32::from_rgb(34, 43, 31))
            .corner_radius(CornerRadius::same(4))
            .stroke(Stroke::new(1.0_f32, Color32::from_rgb(76, 99, 64)))
            .inner_margin(Margin::same(19))
            .show(ui, |ui| {
                ui.label(display("INSTALL COMPLETE", 13.0, SAGE));
                ui.add_space(10.0);
                checklist(ui, "Mod Loader 4.1.9 is beside dirttown.exe");
                checklist(ui, "The bridge and local host are in the mods folder");
                checklist(ui, "A previous loader DLL was backed up if needed");
                checklist(ui, "The uninstaller/updater is copied into DirtMapInstall");
            });
        ui.add_space(22.0);
        Frame::NONE
            .fill(PANEL)
            .corner_radius(CornerRadius::same(3))
            .inner_margin(Margin::same(14))
            .show(ui, |ui| {
                ui.label(display("WHEN THE BROWSER OPENS", 11.0, AMBER));
                ui.add_space(4.0);
                ui.label(body(
                    "It shows “Waiting for a Dirt Town map” on the main menu. Load a site and control a machine to fill in the terrain, then press Map in game or return to the browser.",
                    11.5,
                    MUTED,
                ));
            });
        ui.add_space(21.0);
        if ui
                    .add(
                        egui::Button::new(display("Close launcher", 16.0, INK))
                    .fill(AMBER)
                    .stroke(Stroke::new(1.0_f32, AMBER_HOT))
                    .corner_radius(CornerRadius::same(3))
                    .min_size(Vec2::new(164.0, 43.0)),
            )
            .clicked()
        {
            ui.ctx().send_viewport_cmd(egui::ViewportCommand::Close);
        }
    }

    fn draw_removing(&self, ui: &mut egui::Ui) {
        ui.label(display("Removing Dirt Map", 37.0, TEXT));
        ui.add_space(9.0);
        ui.label(body(
            "Restoring the previous loader state and removing only the Dirt Map mod folder.",
            12.5,
            MUTED,
        ));
        ui.add_space(28.0);
        ui.spinner();
    }

    fn draw_removed(&self, ui: &mut egui::Ui, context: &egui::Context) {
        ui.label(display("Dirt Map was removed.", 37.0, TEXT));
        ui.add_space(8.0);
        ui.label(body(
            "The Dirt Map mod and its installed copy are being cleaned up. Other mods were left alone.",
            12.5,
            MUTED,
        ));
        ui.add_space(24.0);
        if ui
            .add(
                egui::Button::new(display("Close launcher", 16.0, INK))
                    .fill(AMBER)
                    .min_size(Vec2::new(164.0, 43.0)),
            )
            .clicked()
        {
            context.send_viewport_cmd(egui::ViewportCommand::Close);
        }
    }

    fn draw_error(&mut self, ui: &mut egui::Ui, error: String) {
        ui.label(display("The launcher could not finish.", 37.0, Color32::from_rgb(242, 149, 126)));
        ui.add_space(8.0);
        ui.label(body(
            "No game executables were changed. Read the detail below, correct it, then try again.",
            12.5,
            MUTED,
        ));
        ui.add_space(25.0);
        Frame::NONE
            .fill(Color32::from_rgb(52, 31, 26))
            .corner_radius(CornerRadius::same(4))
            .stroke(Stroke::new(1.0_f32, DANGER))
            .inner_margin(Margin::same(16))
            .show(ui, |ui| {
                ui.label(body(error, 12.0, Color32::from_rgb(255, 214, 202)));
            });
        ui.add_space(21.0);
        if ui
            .add(
                egui::Button::new(display("Back to launcher", 15.0, INK))
                    .fill(AMBER)
                    .min_size(Vec2::new(154.0, 41.0)),
            )
            .clicked()
        {
            self.screen = Screen::Ready;
        }
    }
}

impl eframe::App for SetupApp {
    fn update(&mut self, context: &egui::Context, _frame: &mut eframe::Frame) {
        if self.last_process_check.elapsed() > Duration::from_millis(900) {
            self.running = dirt_town_running();
            self.server_online = local_server_online();
            self.last_process_check = Instant::now();
        }
        self.poll_worker();
        let current_screen = screen_key(&self.screen);
        if current_screen != self.screen_key {
            self.screen_key = current_screen;
            context.data_mut(|data| {
                data.insert_temp(egui::Id::new("launcher-screen-enter"), 0.0_f32);
            });
        }
        self.draw_header(context);
        self.draw_main(context);
    }
}

fn display_family() -> FontFamily {
    FontFamily::Name("Barlow Condensed".into())
}

fn screen_key(screen: &Screen) -> u8 {
    match screen {
        Screen::Ready => 0,
        Screen::About => 1,
        Screen::Settings => 2,
        Screen::Working { .. } => 3,
        Screen::Complete => 4,
        Screen::Removing => 5,
        Screen::Removed => 6,
        Screen::Error(_) => 7,
    }
}

fn display(text: impl Into<String>, size: f32, color: Color32) -> RichText {
    RichText::new(text.into())
        .font(FontId::new(size, display_family()))
        .color(color)
}

fn body(text: impl Into<String>, size: f32, color: Color32) -> RichText {
    RichText::new(text.into())
        .font(FontId::new(size, FontFamily::Proportional))
        .color(color)
}

fn configure_style(context: &egui::Context) {
    let mut fonts = FontDefinitions::default();
    fonts.font_data.insert(
        "barlow".to_string(),
        FontData::from_static(FONT_DISPLAY).into(),
    );
    fonts.font_data.insert(
        "plex".to_string(),
        FontData::from_static(FONT_BODY).into(),
    );
    fonts.families.insert(
        FontFamily::Name("Barlow Condensed".into()),
        vec!["barlow".into()],
    );
    fonts
        .families
        .entry(FontFamily::Proportional)
        .or_default()
        .insert(0, "plex".into());
    context.set_fonts(fonts);

    let mut visuals = egui::Visuals::dark();
    visuals.panel_fill = INK;
    visuals.window_fill = INK;
    visuals.window_stroke = Stroke::new(1.0_f32, LINE);
    visuals.selection.bg_fill = Color32::from_rgb(90, 65, 28);
    visuals.selection.stroke = Stroke::new(1.0_f32, AMBER);
    visuals.widgets.inactive.bg_fill = PANEL_RAISED;
    visuals.widgets.inactive.weak_bg_fill = PANEL_RAISED;
    visuals.widgets.inactive.bg_stroke = Stroke::new(1.0_f32, LINE);
    visuals.widgets.inactive.fg_stroke = Stroke::new(1.0_f32, TEXT);
    visuals.widgets.hovered.bg_fill = Color32::from_rgb(51, 59, 48);
    visuals.widgets.hovered.bg_stroke = Stroke::new(1.0_f32, AMBER);
    visuals.widgets.hovered.fg_stroke = Stroke::new(1.0_f32, TEXT);
    visuals.widgets.active.bg_fill = Color32::from_rgb(65, 72, 57);
    visuals.widgets.active.bg_stroke = Stroke::new(1.0_f32, AMBER_HOT);
    visuals.widgets.open.bg_fill = PANEL_RAISED;
    visuals.extreme_bg_color = Color32::from_rgb(24, 29, 24);
    visuals.faint_bg_color = PANEL;
    context.set_visuals(visuals);

    let mut style = (*context.style()).clone();
    style.animation_time = 0.22;
    style.spacing.item_spacing = Vec2::new(9.0, 8.0);
    style.spacing.button_padding = Vec2::new(13.0, 8.0);
    style.visuals.widgets.inactive.corner_radius = CornerRadius::same(3);
    style.visuals.widgets.hovered.corner_radius = CornerRadius::same(3);
    style.visuals.widgets.active.corner_radius = CornerRadius::same(3);
    style.visuals.widgets.inactive.expansion = 0.0;
    style.visuals.widgets.hovered.expansion = 0.0;
    context.set_style(style);
}

fn secondary_button(label: &str, size: [f32; 2]) -> egui::Button<'_> {
    egui::Button::new(body(label, 11.5, TEXT))
        .fill(PANEL_RAISED)
        .stroke(Stroke::new(1.0_f32, LINE))
        .corner_radius(CornerRadius::same(3))
        .min_size(Vec2::new(size[0], size[1]))
}

fn nav_button(ui: &mut egui::Ui, label: &str, active: bool) -> egui::Response {
    ui.add(
        egui::Button::new(body(label, 11.5, if active { TEXT } else { MUTED }))
            .fill(if active { PANEL_RAISED } else { Color32::TRANSPARENT })
            .stroke(Stroke::new(
                1.0_f32,
                if active { LINE } else { Color32::TRANSPARENT },
            ))
            .corner_radius(CornerRadius::same(4))
            .min_size(Vec2::new(70.0, 32.0)),
    )
}

fn server_pill(ui: &mut egui::Ui, online: bool) {
    Frame::NONE
        .fill(if online {
            Color32::from_rgb(37, 47, 38)
        } else {
            Color32::from_rgb(47, 39, 36)
        })
        .corner_radius(CornerRadius::same(10))
        .stroke(Stroke::new(
            1.0_f32,
            if online {
                Color32::from_rgb(75, 101, 77)
            } else {
                Color32::from_rgb(98, 72, 64)
            },
        ))
        .inner_margin(Margin::symmetric(10, 5))
        .show(ui, |ui| {
            ui.label(body(
                if online {
                    "●  Local server online"
                } else {
                    "○  Local server offline"
                },
                10.5,
                if online { SAGE } else { MUTED },
            ));
        });
}

fn settings_line(ui: &mut egui::Ui, label: &str, value: String) {
    ui.label(body(label, 9.5, FAINT));
    ui.add(
        egui::Label::new(body(value, 11.0, TEXT))
            .selectable(true)
            .wrap(),
    );
    ui.add_space(9.0);
}

fn checklist(ui: &mut egui::Ui, text: &str) {
    ui.horizontal(|ui| {
        ui.label(body("✓", 12.0, SAGE));
        ui.label(body(text, 11.5, TEXT));
    });
    ui.add_space(5.0);
}

fn credit_line(ui: &mut egui::Ui, title: &str, detail: &str) {
    ui.label(display(title, 14.0, TEXT));
    ui.label(body(detail, 10.5, MUTED));
    ui.add_space(9.0);
}

fn warning_box(ui: &mut egui::Ui, text: &str) {
    Frame::NONE
        .fill(Color32::from_rgb(57, 45, 24))
        .corner_radius(CornerRadius::same(3))
        .stroke(Stroke::new(1.0_f32, Color32::from_rgb(119, 88, 36)))
        .inner_margin(Margin::same(12))
        .show(ui, |ui| {
            ui.label(display("DIRT TOWN IS RUNNING", 11.0, AMBER_HOT));
            ui.add_space(2.0);
            ui.label(body(text, 11.0, Color32::from_rgb(224, 207, 174)));
        });
}

fn valid_game_dir(path: &Path) -> bool {
    path.join("dirttown.exe").is_file()
}

fn discover_dirt_town() -> Option<String> {
    let mut candidates = Vec::<PathBuf>::new();
    if let Ok(steam) = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey("Software\\Valve\\Steam")
        .and_then(|key| key.get_value::<String, _>("SteamPath"))
    {
        let steam_path = PathBuf::from(steam);
        candidates.push(steam_path.join("steamapps").join("common").join("Dirt Town"));
        let vdf = steam_path
            .join("steamapps")
            .join("libraryfolders.vdf");
        if let Ok(text) = fs::read_to_string(vdf) {
            for path in parse_library_paths(&text) {
                candidates.push(path.join("steamapps").join("common").join("Dirt Town"));
            }
        }
    }
    candidates.extend([
        PathBuf::from(r"C:\Program Files (x86)\Steam\steamapps\common\Dirt Town"),
        PathBuf::from(r"D:\Steam\steamapps\common\Dirt Town"),
        PathBuf::from(r"G:\SteamLibrary\steamapps\common\Dirt Town"),
    ]);
    candidates
        .into_iter()
        .find(|path| valid_game_dir(path))
        .map(|path| path.to_string_lossy().to_string())
}

fn parse_library_paths(vdf: &str) -> Vec<PathBuf> {
    vdf.lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            let key = trimmed.find("\"path\"")?;
            let after_key = &trimmed[key + 6..];
            let value_start = after_key.find('"')?;
            let value_rest = &after_key[value_start + 1..];
            let value_end = value_rest.find('"')?;
            Some(PathBuf::from(
                value_rest[..value_end].replace("\\\\", "\\"),
            ))
        })
        .collect()
}

fn dirt_town_running() -> bool {
    if cfg!(test) {
        return false;
    }
    Command::new("tasklist")
        .args([
            "/FI",
            "IMAGENAME eq dirttown.exe",
            "/NH",
            "/FO",
            "CSV",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()
        .is_some_and(|output| {
            String::from_utf8_lossy(&output.stdout)
                .to_ascii_lowercase()
                .contains("dirttown.exe")
        })
}

fn local_server_online() -> bool {
    let address = SocketAddr::from(([127, 0, 0, 1], 8787));
    TcpStream::connect_timeout(&address, Duration::from_millis(140)).is_ok()
}

fn install_record(game: &Path) -> Result<InstallRecord, String> {
    let path = game.join("DirtMapInstall").join("install.json");
    let text = fs::read_to_string(&path)
        .map_err(|error| format!("No install record at {}: {error}", path.display()))?;
    serde_json::from_str(&text)
        .map_err(|error| format!("The install record could not be read: {error}"))
}

fn install_payload(
    game: &Path,
    sender: &Sender<WorkerMessage>,
    context: &egui::Context,
) -> Result<InstallRecord, String> {
    if !valid_game_dir(game) {
        return Err("dirttown.exe was not found in the selected folder.".to_string());
    }
    if dirt_town_running() {
        return Err("Close Dirt Town before installing Dirt Map.".to_string());
    }

    let install_dir = game.join("DirtMapInstall");
    let mods_dir = game.join("mods");
    let mod_target = mods_dir.join("dirt_map_bridge");
    let install_exe = install_dir.join("DirtMap-Launcher.exe");
    let old_record = install_record(game).ok();
    fs::create_dir_all(&install_dir)
        .map_err(|error| format!("Could not create {}: {error}", install_dir.display()))?;
    fs::create_dir_all(&mods_dir)
        .map_err(|error| format!("Could not create {}: {error}", mods_dir.display()))?;

    progress(sender, context, 0.08, "Checking the existing loader");
    let loader_target = game.join("version.dll");
    let backup_directory = install_dir.join(format!("backup-{}", unix_timestamp()));
    let backup = if let Some(record) = &old_record {
        record
            .loader_backup
            .as_ref()
            .map(PathBuf::from)
            .filter(|path| path.is_file())
            .map(|path| path.to_string_lossy().to_string())
    } else if loader_target.is_file() {
        fs::create_dir_all(&backup_directory)
            .map_err(|error| format!("Could not create a loader backup: {error}"))?;
        let backup_path = backup_directory.join("version.dll");
        fs::copy(&loader_target, &backup_path)
            .map_err(|error| format!("Could not back up version.dll: {error}"))?;
        Some(backup_path.to_string_lossy().to_string())
    } else {
        None
    };

    if mod_target.exists() {
        fs::remove_dir_all(&mod_target)
            .map_err(|error| format!("Could not replace the previous Dirt Map files: {error}"))?;
    }

    progress(sender, context, 0.16, "Unpacking the bridge and local host");
    let payload = load_payload()?;
    let mut archive = ZipArchive::new(Cursor::new(payload.as_slice()))
        .map_err(|error| format!("The embedded installer payload is invalid: {error}"))?;
    let total = archive.len().max(1);
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("Could not read embedded file {index}: {error}"))?;
        let relative = safe_zip_path(&entry.name().replace('\\', "/"))?;
        let target = payload_target(game, &install_dir, &relative, entry.is_dir())?;
        if entry.is_dir() {
            fs::create_dir_all(&target)
                .map_err(|error| format!("Could not create {}: {error}", target.display()))?;
        } else {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)
                    .map_err(|error| format!("Could not create {}: {error}", parent.display()))?;
            }
            let mut output = File::create(&target)
                .map_err(|error| format!("Could not create {}: {error}", target.display()))?;
            std::io::copy(&mut entry, &mut output)
                .map_err(|error| format!("Could not write {}: {error}", target.display()))?;
            output.flush().ok();
        }
        let fraction = 0.16 + ((index + 1) as f32 / total as f32) * 0.68;
        progress(
            sender,
            context,
            fraction,
            &format!("Installing {}", entry.name()),
        );
    }

    if !loader_target.is_file() || !mod_target.join("mod.toml").is_file() {
        return Err("The embedded payload finished without the required bridge files.".to_string());
    }
    let loader_hash = file_sha256(&loader_target)?;
    let current_exe = std::env::current_exe()
        .map_err(|error| format!("Could not locate the launcher executable: {error}"))?;
    if !same_path(&current_exe, &install_exe) {
        progress(sender, context, 0.93, "Copying the launcher into Dirt Town");
        fs::copy(&current_exe, &install_exe)
            .map_err(|error| format!("Could not copy launcher into DirtMapInstall: {error}"))?;
    }
    let legacy_launcher = install_dir.join("DirtMap-Setup.exe");
    if legacy_launcher.is_file() {
        let _ = fs::remove_file(legacy_launcher);
    }

    let record = InstallRecord {
        product: "Dirt Map".to_string(),
        version: APP_VERSION.to_string(),
        game_directory: game.to_string_lossy().to_string(),
        mod_directory: mod_target.to_string_lossy().to_string(),
        loader_path: loader_target.to_string_lossy().to_string(),
        loader_backup: backup,
        installed_loader_sha256: loader_hash,
        installed_at: now_string(),
    };
    let record_text = serde_json::to_string_pretty(&record)
        .map_err(|error| format!("Could not write the install record: {error}"))?;
    fs::write(install_dir.join("install.json"), record_text)
        .map_err(|error| format!("Could not save the install record: {error}"))?;
    progress(sender, context, 1.0, "Install complete");
    Ok(record)
}

fn remove_install(game: &Path) -> Result<(), String> {
    if dirt_town_running() {
        return Err("Close Dirt Town before removing Dirt Map.".to_string());
    }
    let record = install_record(game)?;
    let expected_root = fs::canonicalize(game)
        .map_err(|error| format!("Could not resolve the game folder: {error}"))?;
    let mod_directory = PathBuf::from(&record.mod_directory);
    let expected_mod = expected_root.join("mods").join("dirt_map_bridge");
    if !same_path_lexical(&mod_directory, &expected_mod) {
        return Err("The install record points to an unexpected mod folder; nothing was removed.".to_string());
    }
    if mod_directory.exists() {
        fs::remove_dir_all(&mod_directory)
            .map_err(|error| format!("Could not remove the Dirt Map mod: {error}"))?;
    }

    let loader = PathBuf::from(&record.loader_path);
    if loader.is_file() {
        let current_hash = file_sha256(&loader)?;
        let expected_loader_hash = if record.installed_loader_sha256.is_empty() {
            embedded_loader_sha256()?
        } else {
            record.installed_loader_sha256.clone()
        };
        if current_hash.eq_ignore_ascii_case(&expected_loader_hash) {
            if let Some(backup) = &record.loader_backup {
                let backup = PathBuf::from(backup);
                if backup.is_file() {
                    fs::copy(&backup, &loader)
                        .map_err(|error| format!("Could not restore the previous version.dll: {error}"))?;
                } else {
                    fs::remove_file(&loader)
                        .map_err(|error| format!("Could not remove version.dll: {error}"))?;
                }
            } else {
                fs::remove_file(&loader)
                    .map_err(|error| format!("Could not remove version.dll: {error}"))?;
            }
        }
    }

    schedule_install_dir_cleanup(&expected_root.join("DirtMapInstall"));
    Ok(())
}

fn payload_target(
    game: &Path,
    install_dir: &Path,
    relative: &Path,
    directory: bool,
) -> Result<PathBuf, String> {
    let first = relative
        .components()
        .next()
        .and_then(|component| match component {
            Component::Normal(value) => Some(value.to_string_lossy().to_ascii_lowercase()),
            _ => None,
        });
    let target = match first.as_deref() {
        Some("version.dll") if !directory => game.join("version.dll"),
        Some("mods") => game.join(relative),
        Some("licenses") => install_dir.join("licenses").join(
            relative
                .strip_prefix("licenses")
                .map_err(|_| "Invalid license payload path.".to_string())?,
        ),
        _ => return Err(format!("Unexpected installer payload file: {}", relative.display())),
    };
    Ok(target)
}

fn safe_zip_path(name: &str) -> Result<PathBuf, String> {
    let normalized = name.trim_end_matches('/');
    if normalized.is_empty() {
        return Ok(PathBuf::new());
    }
    let path = PathBuf::from(normalized);
    if path.is_absolute()
        || path.components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err(format!("Unsafe embedded payload path: {name}"));
    }
    Ok(path)
}

fn progress(
    sender: &Sender<WorkerMessage>,
    context: &egui::Context,
    progress: f32,
    message: &str,
) {
    let _ = sender.send(WorkerMessage::Progress(
        progress,
        message.to_string(),
    ));
    context.request_repaint();
}

#[cfg(any(debug_assertions, test))]
fn load_payload() -> Result<Vec<u8>, String> {
    Ok(EMBEDDED_PAYLOAD.to_vec())
}

#[cfg(not(any(debug_assertions, test)))]
fn load_payload() -> Result<Vec<u8>, String> {
    const MARKER: &[u8; 8] = b"DMAPZIP1";
    let executable = std::env::current_exe()
        .map_err(|error| format!("Could not locate the installer payload: {error}"))?;
    let bytes = fs::read(&executable)
        .map_err(|error| format!("Could not read {}: {error}", executable.display()))?;
    let marker = bytes
        .windows(MARKER.len())
        .rposition(|window| window == MARKER)
        .ok_or_else(|| "The installer payload marker is missing.".to_string())?;
    let size_start = marker + MARKER.len();
    if size_start + 8 > bytes.len() {
        return Err("The installer payload size is missing.".to_string());
    }
    let size = u64::from_le_bytes(
        bytes[size_start..size_start + 8]
            .try_into()
            .map_err(|_| "The installer payload size is invalid.".to_string())?,
    ) as usize;
    let start = size_start + 8;
    let end = start
        .checked_add(size)
        .ok_or_else(|| "The installer payload is too large.".to_string())?;
    if end != bytes.len() {
        return Err("The installer payload is truncated or has trailing data.".to_string());
    }
    Ok(bytes[start..end].to_vec())
}

fn file_sha256(path: &Path) -> Result<String, String> {
    let mut file = File::open(path)
        .map_err(|error| format!("Could not read {}: {error}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|error| format!("Could not read {}: {error}", path.display()))?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn embedded_loader_sha256() -> Result<String, String> {
    let payload = load_payload()?;
    let mut archive = ZipArchive::new(Cursor::new(payload.as_slice()))
        .map_err(|error| format!("Could not inspect the embedded loader: {error}"))?;
    let mut loader = archive
        .by_name("version.dll")
        .map_err(|error| format!("The embedded loader is missing: {error}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let count = loader
            .read(&mut buffer)
            .map_err(|error| format!("Could not read the embedded loader: {error}"))?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn same_path(left: &Path, right: &Path) -> bool {
    fs::canonicalize(left)
        .ok()
        .zip(fs::canonicalize(right).ok())
        .is_some_and(|(left, right)| {
            left.to_string_lossy()
                .eq_ignore_ascii_case(&right.to_string_lossy())
        })
}

fn same_path_lexical(left: &Path, right: &Path) -> bool {
    let left = fs::canonicalize(left).unwrap_or_else(|_| left.to_path_buf());
    let right = fs::canonicalize(right).unwrap_or_else(|_| right.to_path_buf());
    left.to_string_lossy()
        .eq_ignore_ascii_case(&right.to_string_lossy())
}

fn schedule_install_dir_cleanup(install_dir: &Path) {
    let path = install_dir.to_string_lossy().replace('"', "");
    let command = format!(
        "ping 127.0.0.1 -n 3 >NUL & rmdir /s /q \"{path}\""
    );
    let _ = Command::new("cmd")
        .args(["/C", &command])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
}

fn unix_timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn now_string() -> String {
    format!("unix:{}", unix_timestamp())
}

fn main() -> eframe::Result {
    let arguments = std::env::args().collect::<Vec<_>>();
    if arguments.get(1).map(String::as_str) == Some("--silent-remove") {
        if let Some(game) = arguments.get(2) {
            let _ = remove_install(Path::new(game));
            return Ok(());
        }
    }
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([920.0, 620.0])
            .with_min_inner_size([820.0, 570.0])
            .with_max_inner_size([1040.0, 720.0])
            .with_resizable(true)
            .with_title("Dirt Map Launcher"),
        centered: true,
        ..Default::default()
    };
    eframe::run_native(
        "Dirt Map Launcher",
        options,
        Box::new(|cc| Ok(Box::new(SetupApp::new(cc)))),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_steam_library_paths() {
        let vdf = r#"
"libraryfolders"
{
    "0" { "path" "C:\\Program Files (x86)\\Steam" }
    "1" { "path" "G:\\SteamLibrary" }
}
"#;
        assert_eq!(
            parse_library_paths(vdf),
            vec![
                PathBuf::from(r"C:\Program Files (x86)\Steam"),
                PathBuf::from(r"G:\SteamLibrary")
            ]
        );
    }

    #[test]
    fn rejects_paths_that_escape_the_extract_root() {
        assert!(safe_zip_path("../version.dll").is_err());
        assert!(safe_zip_path("mods/../../version.dll").is_err());
        assert!(safe_zip_path("/absolute/path").is_err());
        assert_eq!(
            safe_zip_path("mods/dirt_map_bridge/mod.toml").unwrap(),
            PathBuf::from("mods/dirt_map_bridge/mod.toml")
        );
    }

    #[test]
    fn maps_only_expected_payload_roots() {
        let game = Path::new(r"C:\Games\Dirt Town");
        let install = game.join("DirtMapInstall");
        assert_eq!(
            payload_target(game, &install, Path::new("version.dll"), false).unwrap(),
            game.join("version.dll")
        );
        assert_eq!(
            payload_target(
                game,
                &install,
                Path::new("mods/dirt_map_bridge/mod.toml"),
                false
            )
            .unwrap(),
            game.join("mods/dirt_map_bridge/mod.toml")
        );
        assert!(payload_target(game, &install, Path::new("other/file"), false).is_err());
    }

    #[test]
    fn installs_and_removes_the_embedded_payload_in_a_fake_game_folder() {
        let root = std::env::temp_dir().join(format!(
            "dirt-map-launcher-test-{}-{}",
            std::process::id(),
            unix_timestamp()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("dirttown.exe"), b"test executable").unwrap();
        let (sender, receiver) = mpsc::channel();
        let context = egui::Context::default();

        let record = install_payload(&root, &sender, &context).unwrap();
        assert!(root.join("version.dll").is_file());
        assert!(root.join("mods/dirt_map_bridge/mod.toml").is_file());
        assert!(root
            .join("mods/dirt_map_bridge/dirt_map_bootstrap.dll")
            .is_file());
        assert!(root
            .join("mods/dirt_map_bridge/docs/seed/dirt_map_bridge.dll")
            .is_file());
        assert!(root.join("mods/dirt_map_bridge/docs/runtime/node.exe").is_file());
        assert!(root.join("DirtMapInstall/DirtMap-Launcher.exe").is_file());
        assert_eq!(record.version, APP_VERSION);
        assert!(receiver.try_iter().any(|message| {
            matches!(message, WorkerMessage::Progress(progress, _) if progress >= 1.0)
        }));

        remove_install(&root).unwrap();
        assert!(!root.join("mods/dirt_map_bridge").exists());
        assert!(!root.join("version.dll").exists());
        let _ = fs::remove_dir_all(&root);
    }
}
