#include <stdint.h>
#include <stddef.h>
#include <string.h>
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

// All raw game reads and private-layout ground calls pass through these
// functions. MSVC structured exception handling turns an offset mismatch into
// a clean false result instead of an unhandled access violation.

int dm_read_memory(const void* address, void* output, size_t size) {
    if (!address || !output || size == 0 || size > 4096) return 0;
    __try {
        memcpy(output, address, size);
        return 1;
    } __except (EXCEPTION_EXECUTE_HANDLER) {
        return 0;
    }
}

int dm_read_game_string(uintptr_t string_address, char* output, int capacity) {
    if (!string_address || !output || capacity <= 1) return 0;
    output[0] = 0;
    __try {
        const void* pointer = *(const void* const*)string_address;
        uint64_t length = *(const uint64_t*)(string_address + 8);
        if (!pointer || length == 0 || length > (uint64_t)(capacity - 1) || length > 400) return 0;
        memcpy(output, pointer, (size_t)length);
        output[length] = 0;
        return 1;
    } __except (EXCEPTION_EXECUTE_HANDLER) {
        output[0] = 0;
        return 0;
    }
}

int dm_call_ground_height_v2(void* storage, uintptr_t call_address, double x, double z, double* output) {
    if (!storage || !call_address || !output) return 0;
    typedef double (*height_fn)(void*, int, double*);
    double point[3] = { x, 0.0, z };
    __try {
        double result = ((height_fn)call_address)(storage, 0, point);
        *output = result;
        return 1;
    } __except (EXCEPTION_EXECUTE_HANDLER) {
        return 0;
    }
}

int dm_call_ground_material(uint8_t* output, void* storage, uintptr_t call_address, double* position) {
    if (!output || !storage || !call_address || !position) return 0;
    typedef void (*material_fn)(uint8_t*, void*, double*);
    __try {
        ((material_fn)call_address)(output, storage, position);
        return 1;
    } __except (EXCEPTION_EXECUTE_HANDLER) {
        return 0;
    }
}

int dm_call_ground_name(char* output, int capacity, void* storage, uintptr_t call_address, int material_id) {
    if (!output || capacity <= 1 || !storage || !call_address) return 0;
    output[0] = 0;
    struct game_string {
        const char* pointer;
        uint64_t length;
        char buffer[16];
    };
    __try {
        struct game_string value = {0};
        int key = material_id;
        typedef void (*name_fn)(struct game_string*, void*, int*);
        ((name_fn)call_address)(&value, storage, &key);
        if (!value.pointer || value.length == 0 || value.length > (uint64_t)(capacity - 1)) return 0;
        memcpy(output, value.pointer, (size_t)value.length);
        output[value.length] = 0;
        return 1;
    } __except (EXCEPTION_EXECUTE_HANDLER) {
        output[0] = 0;
        return 0;
    }
}
