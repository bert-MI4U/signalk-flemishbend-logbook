# Copilot Instructions

Ignore docs/BvH-Notes.md.

Do not read, modify, reference or use its contents
when generating code or making project changes.


# GitHub Copilot Development Instructions

## 1. General Principles

This repository is part of the Flemish Bend Boat Electronics project.

The project consists of three applications:

1. fmp12-exporter
   Extracts historical information from 2K Yachting Logbook
   Suite Excel exports.

2. signalk-feed
   Replays historical data through Signal K or generates
   native log files for direct import.

3. signalk-flemishbend-logbook
   Records, processes, displays and manages vessel logbook
   information.

These applications form an integrated system but are
developed and maintained independently.

The primary objective is reliable functionality,
data integrity and maintainability.

Preserve all existing working functionality.


## 2. Development Workflow

For every requested change:

### Step 1: Analyze

Before modifying code:

- Inspect the relevant existing implementation.
- Understand dependencies and data flow.
- Identify affected files and functions.
- Identify configuration changes.
- Identify potential compatibility problems.
- Identify existing tests.
- Consider effects on the other applications.

Do not assume functionality is missing without
checking the existing implementation.

Do not invent APIs, configuration keys, field names
or data structures.

### Step 2: Propose

For significant changes, provide:

- Short description of the proposed solution.
- Files that need modification.
- Configuration changes.
- Compatibility considerations.
- Tests required.

Explain important architectural decisions.

If multiple approaches exist, recommend one
and briefly explain the trade-offs.

Ask for clarification when essential information
is missing.

### Step 3: Implement

Work incrementally.

- Make small, focused changes.
- Preserve existing functionality.
- Reuse existing code and components.
- Follow established project conventions.
- Avoid unnecessary dependencies.
- Avoid unrelated refactoring.
- Avoid duplicating existing logic.

Do not rewrite entire modules when a localized
change is sufficient.

Do not modify unrelated applications.

### Step 4: Validate

After implementation:

- Run relevant existing tests.
- Add tests for new functionality.
- Verify backward compatibility.
- Check error handling.
- Check edge cases.
- Check data integrity.

Never claim tests passed unless they were
actually executed successfully.

Report tests that could not be run.

### Step 5: Document

Update documentation as part of the change.

Do not postpone documentation until a later phase.

### Step 6: Report

After completing a change, provide:

1. Summary of changes.
2. Files modified.
3. Configuration changes.
4. Tests performed and results.
5. Known limitations.
6. Recommended next step.

Stop after the requested development step.

Do not automatically implement subsequent phases.


## 3. Code Quality

Write clear, maintainable and well-structured code.

Requirements:

- Use meaningful variable and function names.
- Keep functions focused on a single responsibility.
- Separate business logic from user interfaces.
- Avoid unnecessary complexity.
- Avoid hardcoded paths and values.
- Centralize configurable parameters.
- Validate external input.
- Handle errors explicitly.
- Use appropriate logging.
- Avoid silent failures.

Follow the existing programming language,
formatting conventions and project structure.

Do not introduce a new framework or programming
language without a clear technical justification.


## 4. Code Documentation

Document all significant code changes.

### Functions

Document:

- Purpose.
- Parameters.
- Return values.
- Important assumptions.
- Exceptions or error conditions.
- Side effects where relevant.

Use the language's established documentation style.

For PowerShell, use comment-based help.

For JavaScript/Node.js, use JSDoc where appropriate.

### Complex Logic

Explain non-obvious algorithms and decisions.

Examples:

- Coordinate conversions.
- Timestamp handling.
- Signal K unit conversions.
- NMEA0183 sentence generation.
- Trackpoint matching.
- Data migrations.
- Statistical calculations.

Comments should explain WHY something is done,
not merely repeat WHAT the code does.

Do not add unnecessary comments to obvious code.


## 5. Documentation Maintenance

Maintain README.md as the main user documentation.

Where applicable, maintain:

docs/architecture.md
docs/configuration.md
docs/data-formats.md
docs/testing.md
docs/migration.md

Only create additional documentation files
when they provide meaningful value.

Avoid duplicating the same information across
multiple documents.

### README.md

Keep the README accurate regarding:

- Application purpose.
- Features.
- Requirements.
- Installation.
- Configuration.
- Usage.
- Examples.
- Troubleshooting.
- Known limitations.

### Configuration Documentation

Whenever configuration changes:

Document:

- Configuration key.
- Purpose.
- Data type.
- Default value.
- Allowed values.
- Example.
- Compatibility with previous versions.

Update configuration examples.

Do not leave obsolete configuration instructions.

### Data Format Documentation

Whenever a data format changes:

Document:

- Schema version.
- Field names.
- Data types.
- Units.
- Timestamp conventions.
- Identifiers and relationships.
- Optional fields.
- Compatibility considerations.

Provide representative examples.


## 6. Backward Compatibility

Backward compatibility is a priority.

Do not break existing working functionality
without explicit authorization.

When changing existing structures:

- Identify affected consumers.
- Preserve existing configuration where possible.
- Provide migration logic when necessary.
- Preserve historical records.
- Maintain compatibility with existing exports.
- Add regression tests.

Do not silently rename persistent identifiers,
configuration keys or storage locations.

Do not remove legacy support without approval.


## 7. Data Integrity

Historical logbook data must be preserved accurately.

Rules:

- Never invent missing measurements.
- Never silently discard records.
- Never replace missing values with zero.
- Preserve original timestamps.
- Preserve original record identifiers.
- Preserve relationships between records.
- Preserve measurement units.
- Distinguish measured and calculated values.
- Distinguish source data from derived statistics.

Do not modify source files unless explicitly requested.

Never overwrite existing user data without
explicit authorization.

Use backups and safe migrations for persistent data.


## 8. Timestamps

Timestamp accuracy is critical.

Distinguish between:

1. Original observation timestamp.
2. Source message timestamp.
3. Signal K reception timestamp.
4. Processing timestamp.
5. File creation timestamp.

Historical imports must preserve original
observation timestamps.

Do not replace historical timestamps with
the current system time.

Use UTC internally where appropriate.

Do not assume timestamps without timezone
information are UTC.

Preserve original timestamp precision.

During accelerated replay, distinguish
historical observation time from actual
wall-clock processing time.


## 9. Marine Data Standards

Use established standards whenever applicable.

Relevant standards include:

- Signal K
- NMEA0183
- NMEA2000
- GPX 1.1
- JSON
- ISO 8601

Verify standard paths, units and conventions.

Do not invent Signal K paths.

Use correct units.

Examples:

- Position: decimal degrees.
- Speed: metres per second in Signal K.
- Angles: radians in Signal K.
- NMEA0183 speed: knots.
- NMEA0183 course: degrees.

Document all conversions.

Pay attention to:

- True versus magnetic heading.
- True versus apparent wind.
- TWA versus TWD.
- Port/starboard angle conventions.
- Engine instance numbering.
- Tank instance identifiers.

Do not assume engine or tank numbering
always starts at zero.


## 10. Cross-Application Compatibility

The applications exchange information.

Maintain compatibility between:

fmp12-exporter
    -> GPX / CSV / JSON
    -> signalk-feed
    -> Signal K or native log files
    -> signalk-flemishbend-logbook

When modifying an exchanged format:

1. Identify producers and consumers.
2. Check existing schema definitions.
3. Preserve compatibility where possible.
4. Version the format when necessary.
5. Update documentation.
6. Add integration tests.

Do not modify another application automatically.

If a change is required in another repository,
explain the requirement.
Offer to write a prompt for another chat to do the implementation.


## 11. Testing

Automated testing is required for significant changes.

Use the existing testing framework.

Examples:

- Pester for PowerShell.
- Existing Node.js test framework for JavaScript.

Do not replace a working test framework
without justification.

Tests should cover:

- Normal operation.
- Invalid input.
- Missing values.
- Duplicate records.
- Timestamp handling.
- Unit conversions.
- File handling.
- Configuration migration.
- Backward compatibility.
- Data preservation.

Use small representative test datasets.

Keep test data separate from production data.

Do not modify real historical data during testing.

### Integration Testing

Use the local Signal K server on localhost
where applicable.

Use test directories for generated log files.

Do not inject simulated navigation data into
live vessel systems.

Do not assume successful unit tests prove
end-to-end compatibility.


## 12. File Operations

Treat existing files as valuable user data.

Before writing files:

- Validate input.
- Validate output paths.
- Check for existing files.
- Check permissions.
- Check available disk space where relevant.

Use temporary files or staging directories
for complex exports.

Validate generated files before finalizing them.

Do not overwrite existing files by default.

Do not implement merging unless explicitly requested.

Do not delete user files automatically.


## 13. Configuration Management

Centralize configurable values.

Avoid scattering hardcoded settings throughout code.

Configuration changes must:

- Preserve existing settings.
- Provide sensible defaults.
- Validate user input.
- Remain backward compatible where practical.
- Be documented.

Never store credentials or tokens in committed
configuration files.

Use environment variables or ignored local
configuration files for sensitive information.


## 14. Security and Privacy

Prefer local processing and storage.

Do not introduce cloud dependencies without
explicit justification and approval.

Protect:

- Historical vessel positions.
- Personal logbook information.
- Crew information.
- Credentials.
- Authentication tokens.
- Photos and attachments.

Validate file uploads and external inputs.

Prevent path traversal.

Do not log secrets.

Avoid unnecessary network access.

Do not transmit simulated navigation data to
production systems without explicit authorization.


## 15. Performance

Handle large historical datasets efficiently.

Avoid:

- Repeatedly parsing unchanged source files.
- Loading unnecessary data into memory.
- Blocking the user interface.
- Excessive file writes.
- Unnecessary network requests.

Use streaming or batching where appropriate.

Preserve correctness before optimizing performance.

Do not introduce caching without defining
invalidation and rebuild behaviour.


## 16. Error Handling and Logging

Provide useful error messages.

Errors should identify:

- What failed.
- Which file or record was affected.
- Why it failed, when known.
- What the user can do next.

Avoid swallowing exceptions.

Do not report success after partial failure
without clearly identifying missing results.

Use configurable logging levels where appropriate.

Keep normal logs concise.

Provide detailed diagnostic information
when debugging is enabled.


## 17. Git and Version Control

Before significant changes:

- Check the current working tree.
- Identify existing uncommitted changes.
- Do not overwrite unrelated user modifications.

Keep changes focused and reviewable.

Do not automatically:

- Commit changes.
- Push to GitHub.
- Merge branches.
- Delete branches.
- Rewrite Git history.

Only perform these actions when explicitly requested.

Do not modify personal notes or excluded files.

Respect repository-specific instructions.


## 18. Working With the User

The user prefers incremental development.

Follow these principles:

- Be concise and technically precise.
- Avoid unnecessary explanations.
- Do not assume missing requirements.
- Ask questions when ambiguity affects correctness.
- Explain important trade-offs.
- Challenge technically unsound assumptions.
- Prefer practical solutions over theoretical designs.

When asked to investigate:

Investigate first.

Do not immediately implement changes.

When asked to implement:

Implement only the agreed scope.

When asked to fix a bug:

Identify the cause before modifying code.

Do not repeatedly propose the same unsuccessful fix.

Use actual code and test results as evidence.


## 19. Completion Criteria

A development task is complete only when:

1. The requested functionality is implemented.
2. Existing functionality remains working.
3. Relevant tests pass.
4. Configuration changes are documented.
5. Code documentation is updated.
6. User documentation is updated.
7. Known limitations are reported.

If any criterion cannot be completed,
explicitly report what remains outstanding.


## 20. Final Response Format

After every implementation step, respond using:

### Completed
Brief description of implemented functionality.

### Files Changed
List of modified files.

### Configuration
New or modified configuration settings.

### Tests
Tests executed and their results.

### Documentation
Documentation created or updated.

### Remaining Issues
Known limitations or unresolved questions.

### Next Step
One recommended next action.

Do not proceed automatically.