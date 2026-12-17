//! English-language marketing calendar (CV-41 / SPEC-MARKETING-CALENDAR-001 v3).
//!
//! A compile-time static table of English marketing dates (public holidays,
//! shopping days and social hot days) for four regions: US, UK, CA, AU.
//!
//! Scope contract:
//! - Pure data and pure date functions. No I/O, no clock, no network, no
//!   global mutable state, no new dependencies.
//! - `calendar_system` and the `zh` slot of a name are reserved structure:
//!   v1 fills only `gregorian` and only `en` names.
//! - `substitute day` (observed-day shifting) is explicitly out of scope for
//!   v1; a fixed-date event stays on its literal calendar date.
//! - Region loading and multi-select overlay live here as pure functions;
//!   serialising a selection to a string is provided so the caller can persist
//!   it locally. The store crate itself performs no disk write.
//!
//! All date arithmetic is Gregorian. Easter uses the Western computus
//! (Meeus/Jones/Butcher). `nth < 0` counts from the end of the month.

use std::collections::HashSet;

/// A Gregorian calendar date. `month` is 1..=12, `day` is 1..=31.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Date {
    pub year: i32,
    pub month: u32,
    pub day: u32,
}

impl Date {
    pub const fn new(year: i32, month: u32, day: u32) -> Self {
        Self { year, month, day }
    }
}

/// Day of week, `Sunday = 0` to match Sakamoto's congruence.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Weekday {
    Sunday,
    Monday,
    Tuesday,
    Wednesday,
    Thursday,
    Friday,
    Saturday,
}

impl Weekday {
    pub const fn index(self) -> u32 {
        match self {
            Weekday::Sunday => 0,
            Weekday::Monday => 1,
            Weekday::Tuesday => 2,
            Weekday::Wednesday => 3,
            Weekday::Thursday => 4,
            Weekday::Friday => 5,
            Weekday::Saturday => 6,
        }
    }
}

/// Region a marketing date applies to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Region {
    US,
    UK,
    CA,
    AU,
}

impl Region {
    pub const ALL: [Region; 4] = [Region::US, Region::UK, Region::CA, Region::AU];

    pub const fn code(self) -> &'static str {
        match self {
            Region::US => "US",
            Region::UK => "UK",
            Region::CA => "CA",
            Region::AU => "AU",
        }
    }

    /// Unknown codes are rejected; callers turn that into an empty result.
    pub fn from_code(code: &str) -> Option<Self> {
        match code.trim().to_ascii_uppercase().as_str() {
            "US" => Some(Region::US),
            "UK" => Some(Region::UK),
            "CA" => Some(Region::CA),
            "AU" => Some(Region::AU),
            _ => None,
        }
    }
}

/// Event category.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Category {
    Holiday,
    Shopping,
    Social,
    Seasonal,
}

impl Category {
    pub const fn code(self) -> &'static str {
        match self {
            Category::Holiday => "holiday",
            Category::Shopping => "shopping",
            Category::Social => "social",
            Category::Seasonal => "seasonal",
        }
    }
}

/// Calendar system. v1 fills only `Gregorian`; the rest are reserved.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CalendarSystem {
    Gregorian,
    Lunar,
    Islamic,
    Hebrew,
}

impl CalendarSystem {
    pub const fn code(self) -> &'static str {
        match self {
            CalendarSystem::Gregorian => "gregorian",
            CalendarSystem::Lunar => "lunar",
            CalendarSystem::Islamic => "islamic",
            CalendarSystem::Hebrew => "hebrew",
        }
    }
}

/// Name structure: English is required, Chinese is reserved for a later card.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalizedName {
    pub en: &'static str,
    pub zh: Option<&'static str>,
}

impl LocalizedName {
    pub const fn en(en: &'static str) -> Self {
        Self { en, zh: None }
    }
}

/// How a date is computed for a given year.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DateRule {
    /// Literal month/day (no observed-day shifting in v1).
    Fixed { month: u32, day: u32 },
    /// `nth` weekday of a month; `nth > 0` from the start, `nth < 0` from end.
    NthWeekday {
        month: u32,
        weekday: Weekday,
        nth: i32,
    },
    /// Days relative to Western Easter (Easter itself is offset 0).
    EasterOffset { days: i32 },
    /// Days relative to another event in the same year, by event id.
    Derived {
        base: &'static str,
        offset_days: i32,
    },
}

/// One entry in the compile-time marketing calendar table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MarketingEvent {
    pub id: &'static str,
    pub name: LocalizedName,
    pub date_rule: DateRule,
    pub regions: &'static [Region],
    pub category: Category,
    /// Days in advance a draft should start; `upcoming` exposes from
    /// `date - lead_days`.
    pub lead_days: u32,
    pub content_angles_en: &'static [&'static str],
    pub calendar_system: CalendarSystem,
    /// `true` when the date is an approximation (e.g. Prime Day).
    pub approximate: bool,
}

/// An event resolved to a concrete date in a concrete year.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EventOccurrence {
    pub event: &'static MarketingEvent,
    pub date: Date,
}

/// An upcoming event with the real festival date and the earlier reveal date.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UpcomingEvent {
    pub event: &'static MarketingEvent,
    /// Real festival date (never shifted by `lead_days`).
    pub date: Date,
    /// `date - lead_days`, the first day it is exposed.
    pub reveal_date: Date,
    pub days_until: i32,
}

/// The compile-time table: 63 events across US/UK/CA/AU.
pub static EVENTS: &[MarketingEvent] = &[
    MarketingEvent {
        id: "new_year",
        name: LocalizedName::en("New Year's Day"),
        date_rule: DateRule::Fixed { month: 1, day: 1 },
        regions: &Region::ALL,
        category: Category::Holiday,
        lead_days: 14,
        content_angles_en: &[
            "New-year goal setting hooks",
            "Fresh-start product roundups",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "new_years_eve",
        name: LocalizedName::en("New Year's Eve"),
        date_rule: DateRule::Fixed { month: 12, day: 31 },
        regions: &Region::ALL,
        category: Category::Social,
        lead_days: 7,
        content_angles_en: &[
            "Year-end countdown posts",
            "Celebration outfit and deal guides",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "valentines_day",
        name: LocalizedName::en("Valentine's Day"),
        date_rule: DateRule::Fixed { month: 2, day: 14 },
        regions: &Region::ALL,
        category: Category::Social,
        lead_days: 14,
        content_angles_en: &["Gift guide roundups", "Couples and self-love campaigns"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "st_patricks_day",
        name: LocalizedName::en("St Patrick's Day"),
        date_rule: DateRule::Fixed { month: 3, day: 17 },
        regions: &[Region::US, Region::UK, Region::CA],
        category: Category::Holiday,
        lead_days: 7,
        content_angles_en: &["Green product edits", "Irish heritage story angles"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "easter_sunday",
        name: LocalizedName::en("Easter Sunday"),
        date_rule: DateRule::EasterOffset { days: 0 },
        regions: &Region::ALL,
        category: Category::Holiday,
        lead_days: 14,
        content_angles_en: &[
            "Easter basket and recipe guides",
            "Spring family activity ideas",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "good_friday",
        name: LocalizedName::en("Good Friday"),
        date_rule: DateRule::EasterOffset { days: -2 },
        regions: &[Region::UK, Region::CA, Region::AU],
        category: Category::Holiday,
        lead_days: 7,
        content_angles_en: &["Quiet reflection content", "Long-weekend travel offers"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "easter_monday",
        name: LocalizedName::en("Easter Monday"),
        date_rule: DateRule::EasterOffset { days: 1 },
        regions: &[Region::UK, Region::CA, Region::AU],
        category: Category::Holiday,
        lead_days: 5,
        content_angles_en: &["Easter egg hunt ideas", "Post-holiday family promotions"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "ash_wednesday",
        name: LocalizedName::en("Ash Wednesday"),
        date_rule: DateRule::EasterOffset { days: -46 },
        regions: &[Region::UK, Region::CA, Region::AU],
        category: Category::Social,
        lead_days: 5,
        content_angles_en: &["Lent planning prompts", "Mindful living content"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "palm_sunday",
        name: LocalizedName::en("Palm Sunday"),
        date_rule: DateRule::EasterOffset { days: -7 },
        regions: &[Region::UK, Region::CA, Region::AU],
        category: Category::Social,
        lead_days: 5,
        content_angles_en: &["Holy Week content series", "Spring craft and decor ideas"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "ascension_day",
        name: LocalizedName::en("Ascension Day"),
        date_rule: DateRule::EasterOffset { days: 39 },
        regions: &[Region::UK, Region::CA, Region::AU],
        category: Category::Holiday,
        lead_days: 5,
        content_angles_en: &[
            "Public holiday staycation offers",
            "Spring farewell content",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "whit_monday",
        name: LocalizedName::en("Whit Monday"),
        date_rule: DateRule::EasterOffset { days: 50 },
        regions: &[Region::UK, Region::CA, Region::AU],
        category: Category::Holiday,
        lead_days: 5,
        content_angles_en: &[
            "Bank holiday weekend plans",
            "Outdoor and travel promotions",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "mothers_day_us",
        name: LocalizedName::en("Mother's Day (US)"),
        date_rule: DateRule::NthWeekday {
            month: 5,
            weekday: Weekday::Sunday,
            nth: 2,
        },
        regions: &[Region::US],
        category: Category::Holiday,
        lead_days: 14,
        content_angles_en: &["Mother's Day gift guides", "Family story and tribute posts"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "mothers_day_uk",
        name: LocalizedName::en("Mother's Day (UK)"),
        date_rule: DateRule::EasterOffset { days: -21 },
        regions: &[Region::UK],
        category: Category::Holiday,
        lead_days: 14,
        content_angles_en: &["Mothering Sunday gift edits", "UK family tribute content"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "mothers_day_ca",
        name: LocalizedName::en("Mother's Day (CA)"),
        date_rule: DateRule::NthWeekday {
            month: 5,
            weekday: Weekday::Sunday,
            nth: 2,
        },
        regions: &[Region::CA],
        category: Category::Holiday,
        lead_days: 14,
        content_angles_en: &[
            "Canadian Mother's Day gifts",
            "Family brunch and flower ideas",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "fathers_day",
        name: LocalizedName::en("Father's Day"),
        date_rule: DateRule::NthWeekday {
            month: 6,
            weekday: Weekday::Sunday,
            nth: 3,
        },
        regions: &[Region::US, Region::UK, Region::CA],
        category: Category::Holiday,
        lead_days: 14,
        content_angles_en: &["Father's Day gift guides", "Dad story and tribute posts"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "fathers_day_au",
        name: LocalizedName::en("Father's Day (AU)"),
        date_rule: DateRule::NthWeekday {
            month: 9,
            weekday: Weekday::Sunday,
            nth: 1,
        },
        regions: &[Region::AU],
        category: Category::Holiday,
        lead_days: 14,
        content_angles_en: &[
            "Australian Father's Day gifts",
            "Outdoor family activity ideas",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "independence_day",
        name: LocalizedName::en("Independence Day"),
        date_rule: DateRule::Fixed { month: 7, day: 4 },
        regions: &[Region::US],
        category: Category::Holiday,
        lead_days: 14,
        content_angles_en: &[
            "Fourth of July outfit edits",
            "Backyard party and BBQ guides",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "labor_day",
        name: LocalizedName::en("Labor Day"),
        date_rule: DateRule::NthWeekday {
            month: 9,
            weekday: Weekday::Monday,
            nth: 1,
        },
        regions: &[Region::US, Region::CA],
        category: Category::Holiday,
        lead_days: 10,
        content_angles_en: &["End-of-summer sale launch", "Long-weekend travel offers"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "memorial_day",
        name: LocalizedName::en("Memorial Day"),
        date_rule: DateRule::NthWeekday {
            month: 5,
            weekday: Weekday::Monday,
            nth: -1,
        },
        regions: &[Region::US],
        category: Category::Holiday,
        lead_days: 10,
        content_angles_en: &[
            "Memorial weekend sale kickoff",
            "Remembrance and tribute content",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "mlk_day",
        name: LocalizedName::en("Martin Luther King Jr. Day"),
        date_rule: DateRule::NthWeekday {
            month: 1,
            weekday: Weekday::Monday,
            nth: 3,
        },
        regions: &[Region::US],
        category: Category::Holiday,
        lead_days: 7,
        content_angles_en: &["Service and community stories", "Three-day weekend offers"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "presidents_day",
        name: LocalizedName::en("Presidents' Day"),
        date_rule: DateRule::NthWeekday {
            month: 2,
            weekday: Weekday::Monday,
            nth: 3,
        },
        regions: &[Region::US],
        category: Category::Holiday,
        lead_days: 7,
        content_angles_en: &[
            "Presidents' Day sale event",
            "History-themed content series",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "juneteenth",
        name: LocalizedName::en("Juneteenth"),
        date_rule: DateRule::Fixed { month: 6, day: 19 },
        regions: &[Region::US],
        category: Category::Holiday,
        lead_days: 7,
        content_angles_en: &[
            "Juneteenth heritage features",
            "Community celebration guides",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "veterans_day",
        name: LocalizedName::en("Veterans Day"),
        date_rule: DateRule::Fixed { month: 11, day: 11 },
        regions: &[Region::US],
        category: Category::Holiday,
        lead_days: 7,
        content_angles_en: &["Veteran tribute stories", "Service community offers"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "columbus_day",
        name: LocalizedName::en("Columbus Day"),
        date_rule: DateRule::NthWeekday {
            month: 10,
            weekday: Weekday::Monday,
            nth: 2,
        },
        regions: &[Region::US],
        category: Category::Holiday,
        lead_days: 7,
        content_angles_en: &["Three-day weekend travel", "Autumn outdoor guides"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "thanksgiving",
        name: LocalizedName::en("Thanksgiving (US)"),
        date_rule: DateRule::NthWeekday {
            month: 11,
            weekday: Weekday::Thursday,
            nth: 4,
        },
        regions: &[Region::US],
        category: Category::Holiday,
        lead_days: 21,
        content_angles_en: &[
            "Thanksgiving feast and recipe guides",
            "Gratitude campaign angles",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "black_friday",
        name: LocalizedName::en("Black Friday"),
        date_rule: DateRule::Derived {
            base: "thanksgiving",
            offset_days: 1,
        },
        regions: &[Region::US],
        category: Category::Shopping,
        lead_days: 21,
        content_angles_en: &["Doorbuster deal roundups", "Early-access signup prompts"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "cyber_monday",
        name: LocalizedName::en("Cyber Monday"),
        date_rule: DateRule::Derived {
            base: "thanksgiving",
            offset_days: 4,
        },
        regions: &[Region::US],
        category: Category::Shopping,
        lead_days: 14,
        content_angles_en: &["Online-only deal guides", "Wishlist reminder emails"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "small_business_saturday",
        name: LocalizedName::en("Small Business Saturday"),
        date_rule: DateRule::Derived {
            base: "thanksgiving",
            offset_days: 2,
        },
        regions: &[Region::US],
        category: Category::Shopping,
        lead_days: 10,
        content_angles_en: &["Shop-local spotlights", "Independent brand stories"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "giving_tuesday",
        name: LocalizedName::en("Giving Tuesday"),
        date_rule: DateRule::Derived {
            base: "thanksgiving",
            offset_days: 5,
        },
        regions: &[Region::US],
        category: Category::Social,
        lead_days: 10,
        content_angles_en: &["Charity match campaigns", "Community giving stories"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "christmas",
        name: LocalizedName::en("Christmas Day"),
        date_rule: DateRule::Fixed { month: 12, day: 25 },
        regions: &Region::ALL,
        category: Category::Holiday,
        lead_days: 30,
        content_angles_en: &["Christmas gift guides", "Festive recipe and decor content"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "boxing_day",
        name: LocalizedName::en("Boxing Day"),
        date_rule: DateRule::Fixed { month: 12, day: 26 },
        regions: &[Region::UK, Region::CA, Region::AU],
        category: Category::Holiday,
        lead_days: 10,
        content_angles_en: &[
            "Post-Christmas sale launch",
            "Boxing Day travel and sport edits",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "halloween",
        name: LocalizedName::en("Halloween"),
        date_rule: DateRule::Fixed { month: 10, day: 31 },
        regions: &Region::ALL,
        category: Category::Social,
        lead_days: 14,
        content_angles_en: &[
            "Costume and decor roundups",
            "Spooky limited-edition launches",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "prime_day",
        name: LocalizedName::en("Prime Day (approximate)"),
        date_rule: DateRule::NthWeekday {
            month: 7,
            weekday: Weekday::Tuesday,
            nth: 2,
        },
        regions: &Region::ALL,
        category: Category::Shopping,
        lead_days: 14,
        content_angles_en: &[
            "Mid-year deal previews",
            "Wishlist and lightning-deal prompts",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: true,
    },
    MarketingEvent {
        id: "back_to_school",
        name: LocalizedName::en("Back to School (approximate)"),
        date_rule: DateRule::Fixed { month: 8, day: 15 },
        regions: &Region::ALL,
        category: Category::Shopping,
        lead_days: 14,
        content_angles_en: &[
            "School supply checklists",
            "Routine reset and kid-fashion edits",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: true,
    },
    MarketingEvent {
        id: "canada_day",
        name: LocalizedName::en("Canada Day"),
        date_rule: DateRule::Fixed { month: 7, day: 1 },
        regions: &[Region::CA],
        category: Category::Holiday,
        lead_days: 10,
        content_angles_en: &[
            "Canada Day celebration edits",
            "Red-and-white product roundups",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "canadian_thanksgiving",
        name: LocalizedName::en("Thanksgiving (CA)"),
        date_rule: DateRule::NthWeekday {
            month: 10,
            weekday: Weekday::Monday,
            nth: 2,
        },
        regions: &[Region::CA],
        category: Category::Holiday,
        lead_days: 14,
        content_angles_en: &[
            "Canadian harvest recipe guides",
            "Gratitude and family content",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "australia_day",
        name: LocalizedName::en("Australia Day"),
        date_rule: DateRule::Fixed { month: 1, day: 26 },
        regions: &[Region::AU],
        category: Category::Holiday,
        lead_days: 10,
        content_angles_en: &["Australia Day BBQ guides", "Local brand celebration edits"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "anzac_day",
        name: LocalizedName::en("ANZAC Day"),
        date_rule: DateRule::Fixed { month: 4, day: 25 },
        regions: &[Region::AU],
        category: Category::Holiday,
        lead_days: 10,
        content_angles_en: &["ANZAC tribute content", "Commemoration event guides"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "queens_birthday",
        name: LocalizedName::en("Queen's Birthday (AU)"),
        date_rule: DateRule::NthWeekday {
            month: 6,
            weekday: Weekday::Monday,
            nth: 2,
        },
        regions: &[Region::AU],
        category: Category::Holiday,
        lead_days: 10,
        content_angles_en: &["Long-weekend getaway offers", "Winter sale kickoff"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "melbourne_cup",
        name: LocalizedName::en("Melbourne Cup"),
        date_rule: DateRule::NthWeekday {
            month: 11,
            weekday: Weekday::Tuesday,
            nth: 1,
        },
        regions: &[Region::AU],
        category: Category::Social,
        lead_days: 7,
        content_angles_en: &["Cup Day fashion edits", "Race-day party guides"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "st_georges_day",
        name: LocalizedName::en("St George's Day"),
        date_rule: DateRule::Fixed { month: 4, day: 23 },
        regions: &[Region::UK],
        category: Category::Social,
        lead_days: 5,
        content_angles_en: &["English heritage features", "Red-rose themed edits"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "st_andrews_day",
        name: LocalizedName::en("St Andrew's Day"),
        date_rule: DateRule::Fixed { month: 11, day: 30 },
        regions: &[Region::UK],
        category: Category::Social,
        lead_days: 5,
        content_angles_en: &["Scottish heritage features", "Saltire themed edits"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "st_davids_day",
        name: LocalizedName::en("St David's Day"),
        date_rule: DateRule::Fixed { month: 3, day: 1 },
        regions: &[Region::UK],
        category: Category::Social,
        lead_days: 5,
        content_angles_en: &["Welsh heritage features", "Daffodil themed edits"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "burns_night",
        name: LocalizedName::en("Burns Night"),
        date_rule: DateRule::Fixed { month: 1, day: 25 },
        regions: &[Region::UK],
        category: Category::Social,
        lead_days: 5,
        content_angles_en: &["Scottish supper recipes", "Poetry and heritage posts"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "early_may_bank_holiday",
        name: LocalizedName::en("Early May Bank Holiday"),
        date_rule: DateRule::NthWeekday {
            month: 5,
            weekday: Weekday::Monday,
            nth: 1,
        },
        regions: &[Region::UK],
        category: Category::Holiday,
        lead_days: 7,
        content_angles_en: &["Bank holiday weekend plans", "Garden and outdoor offers"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "spring_bank_holiday",
        name: LocalizedName::en("Spring Bank Holiday"),
        date_rule: DateRule::NthWeekday {
            month: 5,
            weekday: Weekday::Monday,
            nth: -1,
        },
        regions: &[Region::UK],
        category: Category::Holiday,
        lead_days: 7,
        content_angles_en: &["Late-spring weekend guides", "Travel and leisure offers"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "summer_bank_holiday",
        name: LocalizedName::en("Summer Bank Holiday"),
        date_rule: DateRule::NthWeekday {
            month: 8,
            weekday: Weekday::Monday,
            nth: -1,
        },
        regions: &[Region::UK],
        category: Category::Holiday,
        lead_days: 7,
        content_angles_en: &["End-of-summer getaway ideas", "Autumn preview campaigns"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "guy_fawkes_night",
        name: LocalizedName::en("Guy Fawkes Night"),
        date_rule: DateRule::Fixed { month: 11, day: 5 },
        regions: &[Region::UK],
        category: Category::Social,
        lead_days: 7,
        content_angles_en: &["Bonfire night safety guides", "Firework display roundups"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "remembrance_sunday",
        name: LocalizedName::en("Remembrance Sunday"),
        date_rule: DateRule::NthWeekday {
            month: 11,
            weekday: Weekday::Sunday,
            nth: 2,
        },
        regions: &[Region::UK],
        category: Category::Holiday,
        lead_days: 7,
        content_angles_en: &["Remembrance tribute content", "Poppy appeal campaigns"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "april_fools_day",
        name: LocalizedName::en("April Fools' Day"),
        date_rule: DateRule::Fixed { month: 4, day: 1 },
        regions: &Region::ALL,
        category: Category::Social,
        lead_days: 5,
        content_angles_en: &["Playful brand posts", "April Fools campaign teasers"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "earth_day",
        name: LocalizedName::en("Earth Day"),
        date_rule: DateRule::Fixed { month: 4, day: 22 },
        regions: &Region::ALL,
        category: Category::Social,
        lead_days: 7,
        content_angles_en: &[
            "Sustainability product edits",
            "Eco-conscious brand stories",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "cinco_de_mayo",
        name: LocalizedName::en("Cinco de Mayo"),
        date_rule: DateRule::Fixed { month: 5, day: 5 },
        regions: &[Region::US],
        category: Category::Social,
        lead_days: 7,
        content_angles_en: &["Mexican-inspired recipe roundups", "Fiesta party guides"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "singles_day",
        name: LocalizedName::en("Singles' Day"),
        date_rule: DateRule::Fixed { month: 11, day: 11 },
        regions: &Region::ALL,
        category: Category::Shopping,
        lead_days: 7,
        content_angles_en: &["Self-gifting deal guides", "Single-person household edits"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "tax_day",
        name: LocalizedName::en("US Tax Day"),
        date_rule: DateRule::Fixed { month: 4, day: 15 },
        regions: &[Region::US],
        category: Category::Social,
        lead_days: 7,
        content_angles_en: &["Tax-season planning content", "Refund-spend deal guides"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: true,
    },
    MarketingEvent {
        id: "international_womens_day",
        name: LocalizedName::en("International Women's Day"),
        date_rule: DateRule::Fixed { month: 3, day: 8 },
        regions: &Region::ALL,
        category: Category::Social,
        lead_days: 7,
        content_angles_en: &["Women-led brand spotlights", "Inspirational story series"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "world_environment_day",
        name: LocalizedName::en("World Environment Day"),
        date_rule: DateRule::Fixed { month: 6, day: 5 },
        regions: &Region::ALL,
        category: Category::Social,
        lead_days: 5,
        content_angles_en: &["Eco campaign launches", "Zero-waste product edits"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "summer_solstice",
        name: LocalizedName::en("Summer Solstice"),
        date_rule: DateRule::Fixed { month: 6, day: 21 },
        regions: &Region::ALL,
        category: Category::Seasonal,
        lead_days: 7,
        content_angles_en: &[
            "Longest-day celebration content",
            "Summer outfit and travel edits",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: true,
    },
    MarketingEvent {
        id: "winter_solstice",
        name: LocalizedName::en("Winter Solstice"),
        date_rule: DateRule::Fixed { month: 12, day: 21 },
        regions: &Region::ALL,
        category: Category::Seasonal,
        lead_days: 7,
        content_angles_en: &[
            "Cozy winter collection launch",
            "Shortest-day reflection posts",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: true,
    },
    MarketingEvent {
        id: "spring_equinox",
        name: LocalizedName::en("Spring Equinox"),
        date_rule: DateRule::Fixed { month: 3, day: 20 },
        regions: &Region::ALL,
        category: Category::Seasonal,
        lead_days: 7,
        content_angles_en: &["Spring refresh collections", "New-season garden edits"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: true,
    },
    MarketingEvent {
        id: "autumn_equinox",
        name: LocalizedName::en("Autumn Equinox"),
        date_rule: DateRule::Fixed { month: 9, day: 22 },
        regions: &Region::ALL,
        category: Category::Seasonal,
        lead_days: 7,
        content_angles_en: &["Autumn wardrobe edits", "Harvest and pumpkin content"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: true,
    },
    MarketingEvent {
        id: "oktoberfest",
        name: LocalizedName::en("Oktoberfest (approximate)"),
        date_rule: DateRule::Fixed { month: 9, day: 15 },
        regions: &[Region::UK, Region::CA, Region::AU],
        category: Category::Social,
        lead_days: 10,
        content_angles_en: &[
            "Oktoberfest food and beer guides",
            "Bavarian outfit roundups",
        ],
        calendar_system: CalendarSystem::Gregorian,
        approximate: true,
    },
    MarketingEvent {
        id: "world_book_day",
        name: LocalizedName::en("World Book Day"),
        date_rule: DateRule::Fixed { month: 4, day: 23 },
        regions: &[Region::UK],
        category: Category::Social,
        lead_days: 5,
        content_angles_en: &["Book lover gift edits", "Reading list roundups"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
    MarketingEvent {
        id: "st_nicholas_day",
        name: LocalizedName::en("St Nicholas Day"),
        date_rule: DateRule::Fixed { month: 12, day: 6 },
        regions: &[Region::UK, Region::CA, Region::AU],
        category: Category::Social,
        lead_days: 5,
        content_angles_en: &["Early festive gift ideas", "Advent calendar promotions"],
        calendar_system: CalendarSystem::Gregorian,
        approximate: false,
    },
];

/// `true` for Gregorian leap years.
pub fn is_leap_year(year: i32) -> bool {
    year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
}

/// Days in a Gregorian month; `0` for an out-of-range month.
pub fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

/// Sakamoto's congruence: weekday of a valid Gregorian date, `Sunday = 0`.
pub fn weekday_of(date: Date) -> Option<Weekday> {
    let Date { year, month, day } = date;
    if !(1..=12).contains(&month) || day == 0 || day > days_in_month(year, month) {
        return None;
    }
    const T: [u32; 12] = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
    let y = if month < 3 { year - 1 } else { year };
    let w = (y + y.div_euclid(4) - y.div_euclid(100)
        + y.div_euclid(400)
        + T[(month - 1) as usize] as i32
        + day as i32)
        .rem_euclid(7) as u32;
    Some(match w {
        0 => Weekday::Sunday,
        1 => Weekday::Monday,
        2 => Weekday::Tuesday,
        3 => Weekday::Wednesday,
        4 => Weekday::Thursday,
        5 => Weekday::Friday,
        _ => Weekday::Saturday,
    })
}

/// Western Easter (Meeus/Jones/Butcher computus) for a given year.
pub fn easter(year: i32) -> Date {
    let a = year.rem_euclid(19);
    let b = year.div_euclid(100);
    let c = year.rem_euclid(100);
    let d = b.div_euclid(4);
    let e = b.rem_euclid(4);
    let f = (b + 8).div_euclid(25);
    let g = (b - f + 1).div_euclid(3);
    let h = (19 * a + b - d - g + 15).rem_euclid(30);
    let i = c.div_euclid(4);
    let k = c.rem_euclid(4);
    let l = (32 + 2 * e + 2 * i - h - k).rem_euclid(7);
    let m = (a + 11 * h + 22 * l).div_euclid(451);
    let month = (h + l - 7 * m + 114).div_euclid(31) as u32;
    let day = ((h + l - 7 * m + 114).rem_euclid(31) + 1) as u32;
    Date::new(year, month, day)
}

/// `nth` weekday of a month: positive counts from the start, negative from
/// the end (`-1` = last). Returns `None` when the month has no such weekday.
pub fn nth_weekday(year: i32, month: u32, weekday: Weekday, nth: i32) -> Option<Date> {
    let dim = days_in_month(year, month);
    if dim == 0 || nth == 0 {
        return None;
    }
    let first = Date::new(year, month, 1);
    let first_wd = weekday_of(first)?.index() as i32;
    let target = weekday.index() as i32;
    let first_day = 1 + (target - first_wd).rem_euclid(7);
    let dim_i = dim as i32;
    let day = if nth > 0 {
        first_day + (nth - 1) * 7
    } else {
        let last_day = first_day + ((dim_i - first_day) / 7) * 7;
        last_day + (nth + 1) * 7
    };
    if day < 1 || day > dim_i {
        return None;
    }
    Some(Date::new(year, month, day as u32))
}

/// Days since 1970-01-01 for a valid Gregorian date (Howard Hinnant's
/// civil-to-days algorithm). Used for exact day differences.
pub fn ordinal_days(date: Date) -> i64 {
    let Date { year, month, day } = date;
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (if month > 2 { month - 3 } else { month + 9 }) as i32;
    let doy = (153 * mp + 2) / 5 + day as i32 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    (era * 146097 + doe - 719468) as i64
}

/// Add (or subtract) whole days to a date, staying within valid Gregorian
/// dates. Offsets in this table are small; no overflow handling is needed.
pub fn add_days(date: Date, delta: i32) -> Date {
    let Date {
        mut year,
        mut month,
        mut day,
    } = date;
    let mut remaining = delta;
    while remaining > 0 {
        let dim = days_in_month(year, month) as i32;
        let left = dim - day as i32;
        if remaining <= left {
            day = (day as i32 + remaining) as u32;
            return Date::new(year, month, day);
        }
        remaining -= left + 1;
        day = 1;
        month += 1;
        if month > 12 {
            month = 1;
            year += 1;
        }
    }
    while remaining < 0 {
        if day as i32 + remaining >= 1 {
            day = (day as i32 + remaining) as u32;
            return Date::new(year, month, day);
        }
        remaining += day as i32;
        month -= 1;
        if month == 0 {
            month = 12;
            year -= 1;
        }
        day = days_in_month(year, month);
    }
    Date::new(year, month, day)
}

/// Resolve a rule to a date in `year`. Unknown derived bases yield `None`.
pub fn resolve_rule(year: i32, rule: DateRule) -> Option<Date> {
    match rule {
        DateRule::Fixed { month, day } => {
            if day == 0 || day > days_in_month(year, month) {
                None
            } else {
                Some(Date::new(year, month, day))
            }
        }
        DateRule::NthWeekday {
            month,
            weekday,
            nth,
        } => nth_weekday(year, month, weekday, nth),
        DateRule::EasterOffset { days } => Some(add_days(easter(year), days)),
        DateRule::Derived { base, offset_days } => {
            let base_event = EVENTS.iter().find(|event| event.id == base)?;
            let base_date = resolve_rule(year, base_event.date_rule)?;
            Some(add_days(base_date, offset_days))
        }
    }
}

fn contains_region(event: &MarketingEvent, region: Region) -> bool {
    event.regions.contains(&region)
}

fn occurrence(year: i32, event: &'static MarketingEvent) -> Option<EventOccurrence> {
    resolve_rule(year, event.date_rule).map(|date| EventOccurrence { event, date })
}

fn sorted(mut occurrences: Vec<EventOccurrence>) -> Vec<EventOccurrence> {
    occurrences.sort_by(|a, b| a.date.cmp(&b.date).then_with(|| a.event.id.cmp(b.event.id)));
    occurrences
}

/// Events for one region in one year, sorted by date then id.
pub fn list_events(year: i32, region: Region) -> Vec<EventOccurrence> {
    sorted(
        EVENTS
            .iter()
            .filter(|event| contains_region(event, region))
            .filter_map(|event| occurrence(year, event))
            .collect(),
    )
}

/// Same as [`list_events`] but takes a region code; an unknown code yields an
/// empty list (illegal region is always empty, never an error).
pub fn list_events_by_code(year: i32, region_code: &str) -> Vec<EventOccurrence> {
    match Region::from_code(region_code) {
        Some(region) => list_events(year, region),
        None => Vec::new(),
    }
}

/// Events for a category filter within one region. `None` means all.
pub fn list_events_in_category(
    year: i32,
    region: Region,
    category: Option<Category>,
) -> Vec<EventOccurrence> {
    sorted(
        EVENTS
            .iter()
            .filter(|event| contains_region(event, region))
            .filter(|event| category.is_none_or(|wanted| event.category == wanted))
            .filter_map(|event| occurrence(year, event))
            .collect(),
    )
}

/// Multi-select overlay: union of several regions, each event appearing once
/// even if it applies to more than one selected region.
pub fn list_events_in_regions(year: i32, regions: &[Region]) -> Vec<EventOccurrence> {
    let mut seen = HashSet::new();
    sorted(
        EVENTS
            .iter()
            .filter(|event| regions.iter().any(|region| contains_region(event, *region)))
            .filter_map(|event| occurrence(year, event))
            .filter(|item| seen.insert(item.event.id))
            .collect(),
    )
}

fn upcoming_in(year: i32, from: Date, days: u32, regions: &[Region]) -> Vec<UpcomingEvent> {
    if days == 0 {
        return Vec::new();
    }
    let end_exclusive = add_days(from, days as i32);
    let mut result = Vec::new();
    for event in EVENTS {
        if !regions.iter().any(|region| contains_region(event, *region)) {
            continue;
        }
        let Some(date) = occurrence(year, event).map(|item| item.date) else {
            continue;
        };
        let reveal_date = add_days(date, -(event.lead_days as i32));
        if reveal_date >= from && reveal_date < end_exclusive {
            result.push(UpcomingEvent {
                event,
                date,
                reveal_date,
                days_until: (ordinal_days(date) - ordinal_days(from)) as i32,
            });
        }
    }
    result
}

fn sorted_upcoming(mut events: Vec<UpcomingEvent>) -> Vec<UpcomingEvent> {
    events.sort_by(|a, b| a.date.cmp(&b.date).then_with(|| a.event.id.cmp(b.event.id)));
    events
}

/// Events whose `date - lead_days` falls inside `[from, from + days)`, sorted
/// by the real festival date. Checks the current and following year so a
/// window crossing New Year is covered.
pub fn upcoming(from: Date, days: u32, region: Region) -> Vec<UpcomingEvent> {
    let mut result = upcoming_in(from.year, from, days, &[region]);
    result.extend(upcoming_in(from.year + 1, from, days, &[region]));
    sorted_upcoming(result)
}

/// Multi-select variant of [`upcoming`], deduplicated by event id and year.
pub fn upcoming_in_regions(from: Date, days: u32, regions: &[Region]) -> Vec<UpcomingEvent> {
    let mut result = upcoming_in(from.year, from, days, regions);
    result.extend(upcoming_in(from.year + 1, from, days, regions));
    let mut seen = HashSet::new();
    sorted_upcoming(
        result
            .into_iter()
            .filter(|item| seen.insert((item.event.id, item.date)))
            .collect(),
    )
}

/// A user's calendar selection: a region default plus an optional manual
/// multi-select. Manual selection takes priority when non-empty.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CalendarSelection {
    pub default_region: Region,
    pub manual_regions: Vec<Region>,
}

impl CalendarSelection {
    pub fn new(default_region: Region) -> Self {
        Self {
            default_region,
            manual_regions: Vec::new(),
        }
    }

    pub fn with_manual(default_region: Region, manual_regions: Vec<Region>) -> Self {
        let mut canonical = Vec::new();
        for region in manual_regions {
            if !canonical.contains(&region) {
                canonical.push(region);
            }
        }
        Self {
            default_region,
            manual_regions: canonical,
        }
    }

    /// Manual regions win; the default is used only when nothing is selected.
    pub fn effective_regions(&self) -> Vec<Region> {
        let mut result = Vec::new();
        let source = if self.manual_regions.is_empty() {
            vec![self.default_region]
        } else {
            self.manual_regions.clone()
        };
        for region in source {
            if !result.contains(&region) {
                result.push(region);
            }
        }
        result
    }

    /// Stable, compact encoding for local persistence by the caller.
    /// Format: `default=US|manual=UK,CA` (or `default=US|manual=`).
    pub fn encode(&self) -> String {
        let manual = self
            .manual_regions
            .iter()
            .map(|region| region.code())
            .collect::<Vec<_>>()
            .join(",");
        format!("default={}|manual={}", self.default_region.code(), manual)
    }

    /// Parse an encoding produced by [`CalendarSelection::encode`].
    pub fn decode(encoded: &str) -> Option<Self> {
        let (default_part, manual_part) = encoded.split_once('|')?;
        let default_code = default_part.strip_prefix("default=")?;
        let manual_code = manual_part.strip_prefix("manual=")?;
        let default_region = Region::from_code(default_code)?;
        let mut manual_regions = Vec::new();
        if !manual_code.is_empty() {
            for code in manual_code.split(',') {
                let region = Region::from_code(code)?;
                if !manual_regions.contains(&region) {
                    manual_regions.push(region);
                }
            }
        }
        Some(Self {
            default_region,
            manual_regions,
        })
    }

    /// Events for the effective regions in one year.
    pub fn list_events(&self, year: i32) -> Vec<EventOccurrence> {
        list_events_in_regions(year, &self.effective_regions())
    }

    /// Upcoming events for the effective regions.
    pub fn upcoming(&self, from: Date, days: u32) -> Vec<UpcomingEvent> {
        upcoming_in_regions(from, days, &self.effective_regions())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn date(id: &str, year: i32) -> Date {
        let event = EVENTS.iter().find(|event| event.id == id).unwrap();
        resolve_rule(year, event.date_rule).unwrap()
    }

    #[test]
    fn table_has_at_least_60_events_with_unique_ids() {
        assert!(
            EVENTS.len() >= 60,
            "expected >= 60 events, got {}",
            EVENTS.len()
        );
        let mut ids = HashSet::new();
        for event in EVENTS {
            assert!(ids.insert(event.id), "duplicate id {}", event.id);
            assert_eq!(event.calendar_system, CalendarSystem::Gregorian);
            assert!(event.name.zh.is_none(), "v1 must not fill zh names");
            assert!(
                event.content_angles_en.len() >= 2,
                "{} needs >= 2 content angles",
                event.id
            );
            for angle in event.content_angles_en {
                assert!(!angle.trim().is_empty(), "{} has empty angle", event.id);
            }
            assert!(!event.regions.is_empty(), "{} has no region", event.id);
            assert!(
                !event.name.en.trim().is_empty(),
                "{} has empty name",
                event.id
            );
        }
    }

    #[test]
    fn all_required_events_present() {
        let required = [
            "new_year",
            "valentines_day",
            "st_patricks_day",
            "easter_sunday",
            "mothers_day_us",
            "mothers_day_uk",
            "fathers_day",
            "independence_day",
            "labor_day",
            "halloween",
            "thanksgiving",
            "black_friday",
            "cyber_monday",
            "christmas",
            "boxing_day",
            "prime_day",
            "back_to_school",
        ];
        for id in required {
            assert!(EVENTS.iter().any(|event| event.id == id), "missing {}", id);
        }
        assert!(EVENTS.iter().any(|e| e.id == "prime_day" && e.approximate));
        assert!(EVENTS
            .iter()
            .any(|e| e.id == "back_to_school" && e.approximate));
    }

    #[test]
    fn easter_2026_is_april_5() {
        assert_eq!(easter(2026), Date::new(2026, 4, 5));
        assert_eq!(date("easter_sunday", 2026), Date::new(2026, 4, 5));
        assert_eq!(easter(2025), Date::new(2025, 4, 20));
        assert_eq!(easter(2027), Date::new(2027, 3, 28));
    }

    #[test]
    fn floating_dates_2026_match_spec_table() {
        assert_eq!(date("thanksgiving", 2026), Date::new(2026, 11, 26));
        assert_eq!(date("black_friday", 2026), Date::new(2026, 11, 27));
        assert_eq!(date("mothers_day_us", 2026), Date::new(2026, 5, 10));
        assert_eq!(date("mothers_day_uk", 2026), Date::new(2026, 3, 15));
        assert_eq!(date("cyber_monday", 2026), Date::new(2026, 11, 30));
        assert_eq!(date("memorial_day", 2026), Date::new(2026, 5, 25));
        assert_eq!(date("labor_day", 2026), Date::new(2026, 9, 7));
        assert_eq!(date("canadian_thanksgiving", 2026), Date::new(2026, 10, 12));
    }

    #[test]
    fn nth_weekday_positive_and_negative() {
        assert_eq!(
            nth_weekday(2026, 5, Weekday::Sunday, 2),
            Some(Date::new(2026, 5, 10))
        );
        assert_eq!(
            nth_weekday(2026, 5, Weekday::Monday, -1),
            Some(Date::new(2026, 5, 25))
        );
        assert_eq!(
            nth_weekday(2026, 8, Weekday::Monday, -1),
            Some(Date::new(2026, 8, 31))
        );
        // A fifth weekday a month does not have.
        assert_eq!(nth_weekday(2026, 2, Weekday::Sunday, 5), None);
        assert_eq!(nth_weekday(2026, 2, Weekday::Sunday, 0), None);
    }

    #[test]
    fn leap_year_and_fixed_dates() {
        assert!(is_leap_year(2024));
        assert!(!is_leap_year(2100));
        assert!(is_leap_year(2000));
        assert_eq!(days_in_month(2024, 2), 29);
        assert_eq!(days_in_month(2026, 2), 28);
        assert_eq!(date("christmas", 2026), Date::new(2026, 12, 25));
        assert_eq!(date("new_year", 2026), Date::new(2026, 1, 1));
    }

    #[test]
    fn weekday_and_add_days_are_consistent() {
        assert_eq!(weekday_of(Date::new(2026, 11, 26)), Some(Weekday::Thursday));
        assert_eq!(weekday_of(Date::new(2026, 2, 30)), None);
        assert_eq!(add_days(Date::new(2026, 12, 31), 1), Date::new(2027, 1, 1));
        assert_eq!(add_days(Date::new(2026, 1, 1), -1), Date::new(2025, 12, 31));
        assert_eq!(add_days(Date::new(2024, 2, 28), 1), Date::new(2024, 2, 29));
        assert_eq!(ordinal_days(Date::new(1970, 1, 1)), 0);
        assert_eq!(
            ordinal_days(Date::new(2026, 1, 1)) - ordinal_days(Date::new(2025, 1, 1)),
            365
        );
        assert_eq!(
            ordinal_days(Date::new(2024, 3, 1)) - ordinal_days(Date::new(2024, 2, 28)),
            2
        );
    }

    #[test]
    fn region_filter_isolates_events() {
        let us = list_events(2026, Region::US);
        assert!(us.iter().any(|item| item.event.id == "thanksgiving"));
        assert!(us.iter().any(|item| item.event.id == "independence_day"));
        assert!(!us.iter().any(|item| item.event.id == "boxing_day"));
        assert!(!us.iter().any(|item| item.event.id == "canada_day"));

        let uk = list_events(2026, Region::UK);
        assert!(uk.iter().any(|item| item.event.id == "boxing_day"));
        assert!(uk.iter().any(|item| item.event.id == "mothers_day_uk"));
        assert!(!uk.iter().any(|item| item.event.id == "thanksgiving"));

        assert!(list_events_by_code(2026, "ZZ").is_empty());
        assert_eq!(list_events_by_code(2026, "us").len(), us.len());
        for window in us.windows(2) {
            assert!(window[0].date <= window[1].date, "US list not sorted");
        }
    }

    #[test]
    fn category_filter_works() {
        let shopping = list_events_in_category(2026, Region::US, Some(Category::Shopping));
        assert!(shopping.iter().any(|item| item.event.id == "black_friday"));
        assert!(shopping.iter().any(|item| item.event.id == "cyber_monday"));
        assert!(!shopping.iter().any(|item| item.event.id == "christmas"));
        let all = list_events_in_category(2026, Region::US, None);
        assert_eq!(all.len(), list_events(2026, Region::US).len());
    }

    #[test]
    fn multi_select_unions_without_duplicates() {
        let us = list_events(2026, Region::US);
        let uk = list_events(2026, Region::UK);
        let both = list_events_in_regions(2026, &[Region::US, Region::UK]);
        let union: HashSet<&str> = us
            .iter()
            .chain(uk.iter())
            .map(|item| item.event.id)
            .collect();
        let selected: HashSet<&str> = both.iter().map(|item| item.event.id).collect();
        assert_eq!(selected, union);
        assert_eq!(both.len(), selected.len(), "duplicate event in overlay");
        assert!(both.iter().any(|item| item.event.id == "new_year"));
    }

    #[test]
    fn upcoming_returns_real_date_not_reveal_date() {
        let from = Date::new(2026, 11, 1);
        let events = upcoming(from, 45, Region::US);
        let thanksgiving = events
            .iter()
            .find(|item| item.event.id == "thanksgiving")
            .expect("thanksgiving should be in window");
        assert_eq!(thanksgiving.date, Date::new(2026, 11, 26));
        assert_eq!(thanksgiving.reveal_date, Date::new(2026, 11, 5));
        assert_eq!(thanksgiving.days_until, 25);
        assert!(events.iter().any(|item| item.event.id == "black_friday"));
        for window in events.windows(2) {
            assert!(window[0].date <= window[1].date, "upcoming not sorted");
        }
        assert!(upcoming(from, 0, Region::US).is_empty());
    }

    #[test]
    fn selection_default_and_manual_priority_and_persistence() {
        let default_only = CalendarSelection::new(Region::US);
        assert_eq!(default_only.effective_regions(), vec![Region::US]);

        let manual =
            CalendarSelection::with_manual(Region::US, vec![Region::UK, Region::CA, Region::UK]);
        assert_eq!(manual.effective_regions(), vec![Region::UK, Region::CA]);

        let encoded = manual.encode();
        assert_eq!(encoded, "default=US|manual=UK,CA");
        let decoded = CalendarSelection::decode(&encoded).unwrap();
        assert_eq!(decoded, manual);
        assert!(CalendarSelection::decode("garbage").is_none());
        assert_eq!(
            CalendarSelection::new(Region::AU).encode(),
            "default=AU|manual="
        );
        assert_eq!(
            CalendarSelection::decode("default=AU|manual=")
                .unwrap()
                .effective_regions(),
            vec![Region::AU]
        );

        let manual_events = manual.list_events(2026);
        assert!(manual_events
            .iter()
            .any(|item| item.event.id == "boxing_day"));
        assert!(!manual_events
            .iter()
            .any(|item| item.event.id == "thanksgiving"));
    }
}
